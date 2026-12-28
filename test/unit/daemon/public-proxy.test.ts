// The proxy's vouched connections (conduit-test-6zn97.4): a raw SOCKS5 client
// through a real proxy to in-process servers on 127.0.0.1. Ways it could fail,
// each covered below:
//  1. A refused request reaches the Server, is answered other than 403, or
//     goes unreported.
//  2. An allowed request loses its method, path or body, or carries
//     hop-by-hop headers to the Server.
//  3. A later request on a kept-alive connection skips the check.
//  4. A WebSocket upgrade skips the check, or an allowed one is not joined
//     to the Server both ways, the bytes sent with it included.
//  5. TLS passes unread, so its requests and upgrades skip the check; or
//     the proxy opens it with a certificate other than the one it was given,
//     speaks plain HTTP to the Server, or rejects the Server's self-signed
//     certificate; or, given no certificate, pipes TLS on instead of closing.
//  6. A Server that drops mid-body leaves the browser's response open.
//  7. An unreachable Server leaves the browser waiting instead of a 502.
//  8. A check that fails leaves the request or upgrade hanging.
//  9. Bytes sent with the CONNECT are lost.
// 10. A Connect without a check does not join the sockets, or a closed port
//     is not answered connection refused.
// 11. The port changes hands around the check, and the process that took it
//     receives a request, an upgrade or a TLS hello (conduit-test-gna0v.6).
// 12. The browser leaves while the Server has yet to accept, and the proxy
//     keeps its connection open.
// 13. A refused connection's reason is lost, or named for another port.
// 14. A refusal outlives a later connection let through to the same endpoint,
//     or a refused request, which the browser got an answer to, counts as one.
// 15. Remembered refusals grow without bound, or the newest are forgotten.
import { once } from "node:events";
import {
	createServer as createHttpServer,
	type RequestListener,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer, type Server, Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { Effect, PubSub } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PAGE_PROXY_MAX_KNOWN_REFUSALS } from "../../../src/lib/contracts/page-constants.js";
import {
	makeProxyCertificate,
	type ProxyCertificate,
} from "../../../src/lib/domain/daemon/Services/proxy-certificate.js";
import {
	type ProxyDecision,
	type PublicProxy,
	type PublicProxyRefusal,
	publicProxy,
} from "../../../src/lib/domain/daemon/Services/public-proxy.js";

const servers: Server[] = [];
afterEach(async () => {
	await Promise.all(
		servers.splice(0).map((server) => {
			server.close();
			return once(server, "close");
		}),
	);
});

const listen = async (server: Server) => {
	servers.push(server);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (address === null || typeof address === "string")
		throw new Error("no port");
	return address.port;
};

/** A port nothing listens on. */
const closedPort = async () => {
	const server = createServer();
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	server.close();
	await once(server, "close");
	if (address === null || typeof address === "string")
		throw new Error("no port");
	return address.port;
};

/**
 * Each request's method, path, headers and body; answers `seen:<path>`, or a
 * body cut short at /drop. Speaks HTTPS with `tls`.
 */
const httpServer = async (tls?: ProxyCertificate) => {
	const seen: {
		method?: string | undefined;
		url?: string | undefined;
		headers: object;
		body: string;
	}[] = [];
	const handler: RequestListener = (request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", () => {
			seen.push({
				method: request.method,
				url: request.url,
				headers: request.headers,
				body,
			});
			if (request.url === "/drop")
				// Once the head and part of the body are out, the Server dies.
				response.write("part", () => response.socket?.destroy());
			else response.end(`seen:${request.url}`);
		});
	};
	const server = tls
		? createHttpsServer(tls, handler)
		: createHttpServer(handler);
	// An upgrade echoes what follows it, the bytes sent with it included.
	server.on("upgrade", (request, socket: Socket, head: Buffer) => {
		seen.push({ url: request.url, headers: request.headers, body: "" });
		socket.write("HTTP/1.1 101 Switching Protocols\r\n\r\n");
		socket.write(head);
		socket.pipe(socket);
	});
	return { port: await listen(server), seen };
};

/** The next connection this process opens, held so that it never completes. */
const nextDialHeld = () =>
	new Promise<Socket>((resolve) => {
		vi.spyOn(Socket.prototype, "connect").mockImplementationOnce(function (
			this: Socket,
		) {
			resolve(this);
			return this;
		});
	});

const echoServer = () => listen(createServer((socket) => socket.pipe(socket)));

/** Reads until `enough` holds of everything read, or the socket ends. */
const readUntil = (socket: Socket, enough: (read: Buffer) => boolean) =>
	new Promise<Buffer>((resolve) => {
		let read = Buffer.alloc(0);
		const done = () => {
			socket.off("data", onData);
			socket.off("close", done);
			resolve(read);
		};
		const onData = (chunk: Buffer) => {
			read = Buffer.concat([read, chunk]);
			if (enough(read)) done();
		};
		socket.on("data", onData);
		socket.once("close", done);
	});
const readAll = (socket: Socket) => readUntil(socket, () => false);

/** A SOCKS5 CONNECT to 127.0.0.1:`port`, sending `early` with it; the reply code and the socket. */
const socks = async (proxy: number, port: number, early = "") => {
	const socket = connect({ host: "127.0.0.1", port: proxy });
	await once(socket, "connect");
	socket.write(Buffer.from([5, 1, 0]));
	await readUntil(socket, (read) => read.length >= 2);
	socket.write(
		Buffer.concat([
			Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, port >> 8, port & 255]),
			Buffer.from(early),
		]),
	);
	if (early !== "") return { socket, code: undefined };
	const reply = await readUntil(socket, (read) => read.length >= 10);
	return { socket, code: reply[1] };
};

type Reason = "nope";
/** Requests pass with `x-allow: yes`, fail the check with `x-allow: die`, and are refused otherwise. */
const checked = (address = "127.0.0.1"): ProxyDecision<Reason> => ({
	_tag: "Connect",
	address,
	requests: (headers) =>
		headers["x-allow"] === "yes"
			? Effect.succeed(undefined)
			: headers["x-allow"] === "die"
				? Effect.die("check failed")
				: Effect.succeed("nope" as const),
});

/** Runs `body` against a proxy whose policy answers each port from `decisions`; collects refusals. */
const withProxy = (
	decisions: ReadonlyMap<number, ProxyDecision<Reason>>,
	body: (
		proxy: number,
		refusals: PublicProxyRefusal<string>[],
		refusalOf: PublicProxy<string>["refusalOf"],
	) => Promise<void>,
	certificate?: ProxyCertificate,
) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const proxy = yield* publicProxy<Reason>({
					certificate,
					policy: ({ port }) =>
						Effect.succeed(
							decisions.get(port) ?? { _tag: "Refuse", reason: "nope" },
						),
				});
				const subscription = yield* proxy.refusals;
				const refusals: PublicProxyRefusal<string>[] = [];
				yield* Effect.forkScoped(
					PubSub.take(subscription).pipe(
						Effect.map((refusal) => refusals.push(refusal)),
						Effect.forever,
					),
				);
				yield* Effect.promise(() =>
					body(proxy.port, refusals, proxy.refusalOf),
				);
			}),
		),
	);

const get = (path: string, headers: string) =>
	`GET ${path} HTTP/1.1\r\nhost: localhost\r\n${headers}\r\n`;

describe("publicProxy vouched connections", () => {
	it("relays an allowed request without hop-by-hop headers, and refuses one the check refuses (1, 2, 3)", async () => {
		const server = await httpServer();
		await withProxy(
			new Map([[server.port, checked()]]),
			async (proxy, refusals) => {
				const { socket, code } = await socks(proxy, server.port);
				expect(code).toBe(0);
				socket.write(
					"POST /a HTTP/1.1\r\nhost: localhost\r\nx-allow: yes\r\nproxy-connection: keep-alive\r\nkeep-alive: timeout=5\r\nx-kept: 1\r\ncontent-length: 4\r\n\r\nbody",
				);
				const first = await readUntil(socket, (read) =>
					read.toString().includes("seen:/a"),
				);
				expect(first.toString()).toMatch(/^HTTP\/1\.1 200/);
				socket.write(get("/b", "connection: close\r\n"));
				const second = (await readAll(socket)).toString();
				expect(second).toMatch(/^HTTP\/1\.1 403/);
				expect(second).toContain("conduit refused this request");
				expect(server.seen).toHaveLength(1);
				expect(server.seen[0]).toMatchObject({
					method: "POST",
					url: "/a",
					body: "body",
					headers: { "x-allow": "yes", "x-kept": "1" },
				});
				expect(server.seen[0]?.headers).not.toHaveProperty("proxy-connection");
				expect(server.seen[0]?.headers).not.toHaveProperty("keep-alive");
				expect(refusals).toEqual([
					{ host: "127.0.0.1", port: server.port, reason: "nope" },
				]);
			},
		);
	});

	it("joins an allowed upgrade to the Server and refuses another (4)", async () => {
		const server = await httpServer();
		await withProxy(new Map([[server.port, checked()]]), async (proxy) => {
			const upgrade = (allow: string) =>
				get("/ws", `connection: upgrade\r\nupgrade: websocket\r\n${allow}`);
			const allowed = await socks(proxy, server.port);
			allowed.socket.write(`${upgrade("x-allow: yes\r\n")}first`);
			const joined = await readUntil(allowed.socket, (read) =>
				read.toString().endsWith("first"),
			);
			expect(joined.toString()).toMatch(/^HTTP\/1\.1 101/);
			allowed.socket.write("second");
			expect(
				(
					await readUntil(allowed.socket, (read) =>
						read.toString().endsWith("second"),
					)
				).toString(),
			).toBe("second");
			allowed.socket.destroy();
			const refused = await socks(proxy, server.port);
			refused.socket.write(upgrade(""));
			expect((await readAll(refused.socket)).toString()).toMatch(
				/^HTTP\/1\.1 403/,
			);
			expect(server.seen.map(({ url }) => url)).toEqual(["/ws"]);
		});
	});

	it("opens TLS with its certificate and checks each request and upgrade, over TLS to the Server (5)", async () => {
		// The Server's own certificate is self-signed, as a dev server's often is.
		const server = await httpServer(makeProxyCertificate());
		const certificate = makeProxyCertificate();
		await withProxy(
			new Map([[server.port, checked()]]),
			async (proxy, refusals) => {
				/** A tunnel to the Server that trusts nothing but the proxy's certificate. */
				const secure = async () => {
					const socket = tlsConnect({
						socket: (await socks(proxy, server.port)).socket,
						servername: "localhost",
						ca: certificate.cert,
					});
					await once(socket, "secureConnect");
					return socket;
				};
				const requests = await secure();
				requests.write(get("/a", "x-allow: yes\r\n"));
				expect(
					(
						await readUntil(requests, (read) =>
							read.toString().includes("seen:/a"),
						)
					).toString(),
				).toMatch(/^HTTP\/1\.1 200/);
				requests.write(get("/b", "connection: close\r\n"));
				expect((await readAll(requests)).toString()).toMatch(/^HTTP\/1\.1 403/);
				const upgrade = await secure();
				upgrade.write(
					`${get("/ws", "connection: upgrade\r\nupgrade: websocket\r\nx-allow: yes\r\n")}first`,
				);
				const joined = await readUntil(upgrade, (read) =>
					read.toString().endsWith("first"),
				);
				expect(joined.toString()).toMatch(/^HTTP\/1\.1 101/);
				upgrade.destroy();
				expect(server.seen.map(({ url }) => url)).toEqual(["/a", "/ws"]);
				expect(refusals).toEqual([
					{ host: "127.0.0.1", port: server.port, reason: "nope" },
				]);
			},
			certificate,
		);
	});

	it("closes TLS it has no certificate to open (5)", async () => {
		const echo = await echoServer();
		await withProxy(new Map([[echo, checked()]]), async (proxy) => {
			const { socket } = await socks(proxy, echo);
			socket.write(Buffer.from([0x16, 3, 1, 0, 1, 9]));
			expect(await readAll(socket)).toEqual(Buffer.alloc(0));
		});
	});

	it("ends the response when the Server drops mid-body, and answers 502 for an unreachable one (6, 7)", async () => {
		const server = await httpServer();
		const gone = await closedPort();
		await withProxy(
			new Map([
				[server.port, checked()],
				[gone, checked()],
			]),
			async (proxy) => {
				const dropped = await socks(proxy, server.port);
				dropped.socket.write(get("/drop", "x-allow: yes\r\n"));
				const cut = (await readAll(dropped.socket)).toString();
				expect(cut).toMatch(/^HTTP\/1\.1 200/);
				expect(cut).toContain("part");
				expect(cut).not.toContain("0\r\n\r\n");
				const unreachable = await socks(proxy, gone);
				expect(unreachable.code).toBe(0);
				unreachable.socket.write(
					get("/", "x-allow: yes\r\nconnection: close\r\n"),
				);
				expect((await readAll(unreachable.socket)).toString()).toMatch(
					/^HTTP\/1\.1 502/,
				);
			},
		);
	});

	it("closes a request or upgrade whose check fails (8)", async () => {
		const server = await httpServer();
		await withProxy(new Map([[server.port, checked()]]), async (proxy) => {
			const request = await socks(proxy, server.port);
			request.socket.write(get("/", "x-allow: die\r\n"));
			expect((await readAll(request.socket)).toString()).toBe("");
			const upgrade = await socks(proxy, server.port);
			upgrade.socket.write(
				get(
					"/ws",
					"connection: upgrade\r\nupgrade: websocket\r\nx-allow: die\r\n",
				),
			);
			expect((await readAll(upgrade.socket)).toString()).toBe("");
			expect(server.seen).toEqual([]);
		});
	});

	it("drops a connection the Server has yet to accept when the browser leaves (12)", async () => {
		const server = await httpServer();
		await withProxy(new Map([[server.port, checked()]]), async (proxy) => {
			for (const upgrade of ["", "connection: upgrade\r\nupgrade: ws\r\n"]) {
				const { socket } = await socks(proxy, server.port);
				const dialled = nextDialHeld();
				socket.write(get("/", `x-allow: yes\r\n${upgrade}`));
				const closed = once(await dialled, "close");
				socket.destroy();
				await closed;
			}
		});
	});

	it("checks a request sent with the CONNECT (9)", async () => {
		const server = await httpServer();
		await withProxy(new Map([[server.port, checked()]]), async (proxy) => {
			const { socket } = await socks(
				proxy,
				server.port,
				get("/early", "x-allow: yes\r\nconnection: close\r\n"),
			);
			const read = await readAll(socket);
			expect(read[1]).toBe(0);
			expect(read.subarray(10).toString()).toContain("seen:/early");
		});
	});

	it("joins an unchecked Connect, and answers a closed port connection refused (10)", async () => {
		const echo = await echoServer();
		const gone = await closedPort();
		const plain: ProxyDecision<Reason> = {
			_tag: "Connect",
			address: "127.0.0.1",
		};
		await withProxy(
			new Map([
				[echo, plain],
				[gone, plain],
			]),
			async (proxy) => {
				const joined = await socks(proxy, echo);
				expect(joined.code).toBe(0);
				joined.socket.write("ping");
				expect(
					(
						await readUntil(joined.socket, (read) => read.length >= 4)
					).toString(),
				).toBe("ping");
				joined.socket.destroy();
				expect((await socks(proxy, gone)).code).toBe(5);
			},
		);
	});

	it.each([
		["request", "", false],
		["upgrade", "connection: upgrade\r\nupgrade: websocket\r\n", false],
		["TLS request", "", true],
		["TLS upgrade", "connection: upgrade\r\nupgrade: websocket\r\n", true],
	] as const)("sends no byte of a %s to a process that takes the port as the check passes or before it (11)", async (_, headers, secure) => {
		const certificate = makeProxyCertificate();
		const received: Buffer[] = [];
		const taker = createServer((socket) => {
			socket.on("data", (chunk: Buffer) => {
				received.push(chunk);
				socket.destroy();
			});
			socket.on("error", () => {});
		});
		const server = await httpServer(secure ? certificate : undefined);
		const [listener] = servers;
		if (listener === undefined) throw new Error("no server");
		let checks = 0;
		await withProxy(
			new Map([
				[
					server.port,
					{
						_tag: "Connect",
						address: "127.0.0.1",
						// Answers who held the port as it ran; the first call then hands it over.
						requests: () =>
							Effect.promise(async () => {
								checks += 1;
								if (checks > 1) return "nope" as const;
								listener.close();
								servers.push(taker);
								taker.listen(server.port, "127.0.0.1");
								await once(taker, "listening");
								return undefined;
							}),
					},
				],
			]),
			async (proxy) => {
				const ask = async (path: string) => {
					const { socket } = await socks(proxy, server.port);
					const browser = secure
						? tlsConnect({ socket, rejectUnauthorized: false })
						: socket;
					browser.write(get(path, headers));
					await readUntil(browser, (read) => read.includes("\r\n\r\n"));
					browser.destroy();
				};
				await ask("/as-it-passes");
				await ask("/before");
			},
			certificate,
		);
		expect(checks).toBe(2);
		expect(Buffer.concat(received)).toHaveLength(0);
	});
});

describe("publicProxy refusalOf", () => {
	const refused = (port: number) => ({
		host: "127.0.0.1",
		port,
		reason: "nope",
	});

	it("names why an endpoint's newest connection was refused, until one is let through (13, 14)", async () => {
		const server = await httpServer();
		const decisions = new Map<number, ProxyDecision<Reason>>();
		await withProxy(decisions, async (proxy, _refusals, refusalOf) => {
			expect(
				refusalOf({ host: "127.0.0.1", port: server.port }),
			).toBeUndefined();
			expect((await socks(proxy, server.port)).code).not.toBe(0);
			expect(refusalOf({ host: "127.0.0.1", port: server.port })).toEqual(
				refused(server.port),
			);
			expect(
				refusalOf({ host: "127.0.0.1", port: server.port + 1 }),
			).toBeUndefined();

			decisions.set(server.port, checked());
			const { socket } = await socks(proxy, server.port);
			expect(
				refusalOf({ host: "127.0.0.1", port: server.port }),
			).toBeUndefined();
			// The browser got an answer to this one: the connection stood.
			socket.write(get("/a", "connection: close\r\n"));
			expect((await readAll(socket)).toString()).toMatch(/^HTTP\/1\.1 403/);
			expect(
				refusalOf({ host: "127.0.0.1", port: server.port }),
			).toBeUndefined();
		});
	});

	it("forgets the endpoint refused longest ago past the cap (15)", async () => {
		await withProxy(new Map(), async (proxy, _refusals, refusalOf) => {
			const last = PAGE_PROXY_MAX_KNOWN_REFUSALS + 1;
			for (let port = 1; port < last; port++) await socks(proxy, port);
			await socks(proxy, 1);
			await socks(proxy, last);
			expect(refusalOf({ host: "127.0.0.1", port: 1 })).toEqual(refused(1));
			expect(refusalOf({ host: "127.0.0.1", port: 2 })).toBeUndefined();
			expect(refusalOf({ host: "127.0.0.1", port: last })).toEqual(
				refused(last),
			);
		});
	});
});
