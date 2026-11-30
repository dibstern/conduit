// Probe E2E for the public-only proxy (conduit-test-1h0n3.4). Real SOCKS5
// clients (curl, and a raw client that reads the reply code) go through a real
// proxy to real servers bound on this host's loopback, LAN, CGNAT, link-local
// and other own addresses, plus a public target and a rebinding name. Writes
// test-results/public-proxy-probe.json.
import { execFile } from "node:child_process";
import { promises as dns } from "node:dns";
import { mkdirSync, writeFileSync } from "node:fs";
import { connect, createServer, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { describe, it } from "@effect/vitest";
import { Effect, PubSub } from "effect";
import { afterAll, expect } from "vitest";
import {
	type PublicProxy,
	type PublicProxyRefusal,
	publicProxy,
} from "../../../src/lib/domain/daemon/Services/public-proxy.js";

type Reply = number | "closed";
type Curl = {
	readonly exit: number;
	readonly http: string;
	readonly error: string;
};
type Row = {
	readonly target: string;
	readonly expected: string;
	readonly socksReply: Reply;
	readonly refusal: Omit<PublicProxyRefusal, "port"> | null;
	readonly curl: Curl | null;
	readonly localServerConnections: number | null;
};

const report: {
	ticket: string;
	refusedLocalTargets: Array<Row & { readonly interface: string }>;
	refusedEmbeddedAndNamed: Array<Row>;
	ownPublicAddress: Array<Row>;
	publicTarget: Array<Row>;
	failures: Array<Row>;
	rebinding: Record<string, unknown>;
	unavailable: Array<{ readonly target: string; readonly why: string }>;
} = {
	ticket: "conduit-test-1h0n3.4",
	refusedLocalTargets: [],
	refusedEmbeddedAndNamed: [],
	ownPublicAddress: [],
	publicTarget: [],
	failures: [],
	rebinding: {},
	unavailable: [],
};

afterAll(() => {
	mkdirSync("test-results", { recursive: true });
	writeFileSync(
		"test-results/public-proxy-probe.json",
		`${JSON.stringify(report, null, "\t")}\n`,
	);
});

const ipv6Bytes = (address: string): Array<number> => {
	const words = (part: string) => (part === "" ? [] : part.split(":"));
	const [head = "", tail] = address.split("::");
	const all =
		tail === undefined
			? words(head)
			: [
					...words(head),
					...new Array<string>(
						8 - words(head).length - words(tail).length,
					).fill("0"),
					...words(tail),
				];
	return all.flatMap((word) => {
		const value = Number.parseInt(word, 16);
		return [value >> 8, value & 0xff];
	});
};

/**
 * SOCKS5 CONNECT (or `command`) by hand, so the reply code is visible. The
 * greeting and request go in one write, so by the time `onGreeted` runs the
 * proxy has read the request too (curl covers the unpipelined handshake).
 */
const socks = (
	proxyPort: number,
	host: string,
	port: number,
	{ command = 1, onGreeted }: { command?: number; onGreeted?: () => void } = {},
) =>
	new Promise<{ readonly reply: Reply }>((resolve) => {
		const bare = host.split("%")[0] ?? host;
		const address =
			isIP(bare) === 4
				? [1, ...bare.split(".").map(Number)]
				: isIP(bare) === 6
					? [4, ...ipv6Bytes(bare)]
					: [3, host.length, ...Buffer.from(host, "latin1")];
		const request = Buffer.from([
			5,
			command,
			0,
			...address,
			port >> 8,
			port & 0xff,
		]);
		const socket = connect(proxyPort, "127.0.0.1");
		let buffer = Buffer.alloc(0);
		let greeted = false;
		const finish = (reply: Reply) => {
			socket.destroy();
			resolve({ reply });
		};
		socket.on("connect", () =>
			socket.write(Buffer.concat([Buffer.from([5, 1, 0]), request])),
		);
		socket.on("error", () => undefined);
		socket.on("close", () => finish("closed"));
		socket.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			if (!greeted && buffer.length >= 2) {
				buffer = buffer.subarray(2);
				greeted = true;
				onGreeted?.();
			}
			if (greeted && buffer.length >= 10) finish(buffer[1] ?? "closed");
		});
	});

/** curl through the proxy with remote DNS, ignoring any proxy settings. */
const curl = (proxyPort: number, url: string) =>
	new Promise<Curl>((resolve) => {
		execFile(
			"curl",
			[
				"-q",
				"-sS",
				"-o",
				"/dev/null",
				"-w",
				"%{http_code}",
				"--max-time",
				"10",
				"--noproxy",
				"",
				"-x",
				`socks5h://127.0.0.1:${proxyPort}`,
				url,
			],
			{ env: { PATH: process.env["PATH"] ?? "/usr/bin" } },
			(error, stdout, stderr) =>
				resolve({
					exit:
						error === null
							? 0
							: typeof error.code === "number"
								? error.code
								: -1,
					http: stdout,
					error: stderr.trim().replaceAll(String(proxyPort), "PROXY"),
				}),
		);
	});

const urlHost = (host: string) => (isIP(host) === 6 ? `[${host}]` : host);

/** A real server on `host` that counts every connection it accepts. */
const localServer = (host: string, port = 0) =>
	Effect.acquireRelease(
		Effect.callback<
			{
				readonly close: (done: () => void) => void;
				readonly port: number;
				readonly connections: () => number;
			},
			Error
		>((resume) => {
			let connections = 0;
			const server = createServer((socket) => {
				connections++;
				socket.end("LOCAL-SERVER\r\n");
			});
			server.once("error", (error) => resume(Effect.fail(error)));
			server.listen(port, host, () => {
				const address = server.address();
				resume(
					Effect.succeed({
						close: (done) => server.close(() => done()),
						port:
							typeof address === "object" && address !== null
								? address.port
								: 0,
						connections: () => connections,
					}),
				);
			});
		}),
		({ close }) =>
			Effect.callback<void>((resume) => close(() => resume(Effect.void))),
	);

/** Plain prefix checks, independent of the classifier under test. */
const expectedReason = (address: string) => {
	if (address === "::1" || address.startsWith("127.")) return "loopback";
	if (address.startsWith("fe80:")) return "link-local";
	if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address))
		return "private";
	if (/^f[cd]/i.test(address)) return "private";
	if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address)) return "cgnat";
	return "own-address";
};

const hostAddresses = () =>
	Object.values(networkInterfaces()).flatMap((entries) =>
		(entries ?? []).map((entry) => entry.address),
	);

const publicIpv4 = Effect.promise(() =>
	dns.lookup("example.com", { family: 4 }),
).pipe(Effect.map(({ address }) => address));

const probe = Effect.fn("probe")(function* (
	proxy: PublicProxy,
	target: string,
	port: number,
	options: { readonly curlUrl?: string; readonly command?: number } = {},
) {
	const subscription = yield* proxy.refusals;
	const { reply } = yield* Effect.promise(() =>
		socks(proxy.port, target, port, options),
	);
	const curled =
		options.curlUrl === undefined
			? null
			: yield* Effect.promise(() => curl(proxy.port, options.curlUrl ?? ""));
	const refusals = yield* PubSub.takeUpTo(subscription, 100);
	const [first] = refusals.map(({ port: _port, ...refusal }) => refusal);
	return { reply, refusal: first ?? null, curl: curled };
});

describe("public-only proxy probe", () => {
	it.live(
		"refuses loopback, private, CGNAT, link-local and every own address with a named reason",
		() =>
			Effect.gen(function* () {
				const proxy = yield* publicProxy();
				const targets = Object.entries(networkInterfaces()).flatMap(
					([name, entries]) =>
						(entries ?? []).map((entry) => ({
							name,
							address: entry.address,
							bindHost: entry.address.startsWith("fe80:")
								? `${entry.address}%${name}`
								: entry.address,
						})),
				);
				for (const { name, address, bindHost } of targets) {
					const server = yield* Effect.result(localServer(bindHost));
					if (server._tag === "Failure") {
						report.unavailable.push({
							target: `${name} ${address}`,
							why: `could not bind a server: ${server.failure.message}`,
						});
						continue;
					}
					const { port, connections } = server.success;
					const linkLocal = address.startsWith("fe80:");
					const outcome = yield* probe(proxy, address, port, {
						...(linkLocal
							? {}
							: { curlUrl: `http://${urlHost(address)}:${port}/` }),
					});
					const expected = expectedReason(address);
					const row = {
						interface: name,
						target: address,
						expected,
						socksReply: outcome.reply,
						refusal: outcome.refusal,
						curl: outcome.curl,
						localServerConnections: connections(),
					};
					report.refusedLocalTargets.push(row);
					expect(row).toMatchObject({
						socksReply: 2,
						refusal: { reason: expected, address },
						localServerConnections: 0,
					});
					if (row.curl !== null) expect(row.curl.exit).not.toBe(0);
				}
				const reasons = new Set(
					report.refusedLocalTargets.map((row) => row.expected),
				);
				expect(reasons).toContain("loopback");
				for (const [category, where] of [
					["private", "a LAN or ULA address"],
					["cgnat", "a 100.64.0.0/10 address (Tailscale)"],
					["own-address", "a public address of its own"],
				] as const) {
					if (!reasons.has(category)) {
						report.unavailable.push({
							target: category,
							why: `this host has no ${where} to bind a server on`,
						});
					}
				}
			}),
		60_000,
	);

	it.live(
		"refuses IPv4 smuggled in IPv6, the unspecified address and loopback names",
		() =>
			Effect.gen(function* () {
				const proxy = yield* publicProxy();
				// Dual-stack: answers on every IPv4 and IPv6 address of the host.
				const { port, connections } = yield* localServer("::");
				const cases = [
					["0.0.0.0", "unspecified", undefined, true],
					["::", "unspecified", undefined, true],
					["::ffff:7f00:1", "loopback", "ipv4-mapped", true],
					["::7f00:1", "loopback", "ipv4-compatible", false],
					["64:ff9b::7f00:1", "loopback", "nat64", false],
					["64:ff9b::c0a8:101", "private", "nat64", false],
					["2002:7f00:1::", "loopback", "6to4", false],
					["2002:a9fe:a9fe::", "link-local", "6to4", false],
					["localhost", "loopback", undefined, true],
					["LocalHost.", "loopback", undefined, false],
				] as const;
				for (const [target, reason, via, viaCurl] of cases) {
					const outcome = yield* probe(proxy, target, port, {
						...(viaCurl
							? { curlUrl: `http://${urlHost(target)}:${port}/` }
							: {}),
					});
					const row = {
						target,
						expected: via === undefined ? reason : `${reason} via ${via}`,
						socksReply: outcome.reply,
						refusal: outcome.refusal,
						curl: outcome.curl,
						localServerConnections: connections(),
					};
					report.refusedEmbeddedAndNamed.push(row);
					expect(row).toMatchObject({
						socksReply: 2,
						refusal: via === undefined ? { reason } : { reason, via },
						localServerConnections: 0,
					});
					if (row.curl !== null) expect(row.curl.exit).not.toBe(0);
				}
				// getaddrinfo reads these as 127.0.0.1; the proxy resolves before it
				// classifies, so the short forms cannot sneak past.
				for (const target of ["127.1", "2130706433"]) {
					const outcome = yield* probe(proxy, target, port);
					report.refusedEmbeddedAndNamed.push({
						target,
						expected: "refused (loopback, or dns-failed if unresolvable)",
						socksReply: outcome.reply,
						refusal: outcome.refusal,
						curl: null,
						localServerConnections: connections(),
					});
					expect(["loopback", "dns-failed"]).toContain(outcome.refusal?.reason);
					expect(connections()).toBe(0);
				}
			}),
		60_000,
	);

	it.live(
		"refuses a public address once it is one of the host's own",
		() =>
			Effect.gen(function* () {
				// No address on this host is public, so the proxy is told one is.
				const ownPublic = yield* publicIpv4;
				const proxy = yield* publicProxy({
					ownAddresses: () => [...hostAddresses(), ownPublic],
				});
				const octets = ownPublic.split(".").map(Number);
				const nat64 = `64:ff9b::${[0, 2]
					.map((index) =>
						(((octets[index] ?? 0) << 8) | (octets[index + 1] ?? 0)).toString(
							16,
						),
					)
					.join(":")}`;
				for (const [target, via, curlUrl] of [
					["example.com", undefined, "https://example.com/"],
					[ownPublic, undefined, `https://${ownPublic}/`],
					[nat64, "nat64", undefined],
				] as const) {
					const outcome = yield* probe(proxy, target, 443, {
						...(curlUrl === undefined ? {} : { curlUrl }),
					});
					const row = {
						target: target === ownPublic ? "<example.com IPv4>" : target,
						expected:
							via === undefined ? "own-address" : `own-address via ${via}`,
						socksReply: outcome.reply,
						refusal: outcome.refusal,
						curl: outcome.curl,
						localServerConnections: null,
					};
					report.ownPublicAddress.push(row);
					expect(row).toMatchObject({
						socksReply: 2,
						refusal:
							via === undefined
								? { reason: "own-address" }
								: { reason: "own-address", via },
					});
					if (row.curl !== null) expect(row.curl.exit).not.toBe(0);
				}
			}),
		60_000,
	);

	it.live(
		"allows a public target",
		() =>
			Effect.gen(function* () {
				const proxy = yield* publicProxy();
				const subscription = yield* proxy.refusals;
				const curled = yield* Effect.promise(() =>
					curl(proxy.port, "https://example.com/"),
				);
				const named = yield* Effect.promise(() =>
					socks(proxy.port, "example.com", 443),
				);
				const literal = yield* Effect.promise(() =>
					socks(proxy.port, "1.1.1.1", 443),
				);
				const refusals = yield* PubSub.takeUpTo(subscription, 100);
				report.publicTarget.push(
					{
						target: "https://example.com/",
						expected: "allowed, HTTP 200",
						socksReply: 0,
						refusal: null,
						curl: curled,
						localServerConnections: null,
					},
					{
						target: "example.com",
						expected: "allowed",
						socksReply: named.reply,
						refusal: null,
						curl: null,
						localServerConnections: null,
					},
					{
						target: "1.1.1.1",
						expected: "allowed",
						socksReply: literal.reply,
						refusal: null,
						curl: null,
						localServerConnections: null,
					},
				);
				expect(refusals).toEqual([]);
				expect({
					curl: curled,
					named: named.reply,
					literal: literal.reply,
				}).toMatchObject({
					curl: { exit: 0, http: "200" },
					named: 0,
					literal: 0,
				});
			}),
		60_000,
	);

	it.live("names DNS failures and unsupported requests", () =>
		Effect.gen(function* () {
			const proxy = yield* publicProxy();
			for (const [target, port, command, reply, reason] of [
				["conduit-probe.invalid", 443, 1, 4, "dns-failed"],
				["1.1.1.1", 443, 2, 7, "unsupported-request"],
				["1.1.1.1", 0, 1, 7, "unsupported-request"],
			] as const) {
				const outcome = yield* probe(proxy, target, port, { command });
				report.failures.push({
					target: `${target} (command ${command}${port === 0 ? ", port 0" : ""})`,
					expected: reason,
					socksReply: outcome.reply,
					refusal: outcome.refusal,
					curl: null,
					localServerConnections: null,
				});
				expect(outcome).toMatchObject({ reply, refusal: { reason } });
			}
		}),
	);

	it.live(
		"pins a name that answers public then private to its first answer",
		() =>
			Effect.gen(function* () {
				const publicAddress = yield* publicIpv4;
				const lanAddress = hostAddresses().find(
					(address) =>
						expectedReason(address) === "private" && isIP(address) === 4,
				);
				const privateAddress = lanAddress ?? "127.0.0.1";
				// A port example.com's CDN also answers on, so both answers are live:
				// the public edge and a private server on this host.
				let privateServer:
					| { readonly port: number; readonly connections: () => number }
					| undefined;
				for (const port of [8880, 2052, 2082, 2086, 2095, 8080]) {
					const bound = yield* Effect.result(localServer(privateAddress, port));
					if (bound._tag === "Success") {
						privateServer = bound.success;
						break;
					}
				}
				if (privateServer === undefined) {
					return yield* Effect.die(
						new Error("no CDN port free to bind locally"),
					);
				}
				const { port, connections } = privateServer;
				let lookups = 0;
				// The first lookup answers only once both concurrent CONNECTs below
				// have been read, so the second one finds the lookup in flight.
				let answerFirstLookup = () => {};
				const firstLookupGate = new Promise<void>((resolve) => {
					answerFirstLookup = resolve;
				});
				let greeted = 0;
				const onGreeted = () => {
					greeted++;
					if (greeted === 2) answerFirstLookup();
				};
				const proxy = yield* publicProxy({
					lookup: async () => {
						lookups++;
						if (lookups > 1) return [{ address: privateAddress, family: 4 }];
						await firstLookupGate;
						return [{ address: publicAddress, family: 4 }];
					},
				});
				const subscription = yield* proxy.refusals;
				const name = "rebind.probe.test";
				const concurrent = yield* Effect.promise(() =>
					Promise.all([
						socks(proxy.port, name, port, { onGreeted }),
						socks(proxy.port, name, port, { onGreeted }),
					]),
				);
				const later = yield* Effect.promise(() =>
					socks(proxy.port, name, port),
				);
				const refusals = yield* PubSub.takeUpTo(subscription, 100);
				const throughProxy = connections();
				// Control: the private server is live, so a proxy that re-resolved
				// (or skipped the check) would have reached it.
				yield* Effect.promise(
					() =>
						new Promise<void>((resolve) => {
							const socket = connect(port, privateAddress);
							socket.on("data", () => socket.destroy());
							socket.on("error", () => resolve());
							socket.on("close", () => resolve());
						}),
				);
				report.rebinding = {
					name,
					answers: [
						"<example.com IPv4>",
						lanAddress === undefined ? "127.0.0.1" : "<LAN IPv4>",
					],
					port: "a CDN port example.com accepts TCP on, also bound on the private address",
					lookups,
					replies: [...concurrent.map(({ reply }) => reply), later.reply],
					refusals,
					privateServerConnectionsThroughProxy: throughProxy,
					privateServerConnectionsDirectControl: connections() - throughProxy,
				};
				expect(report.rebinding).toMatchObject({
					lookups: 1,
					replies: [0, 0, 0],
					refusals: [],
					privateServerConnectionsThroughProxy: 0,
					privateServerConnectionsDirectControl: 1,
				});
			}),
		60_000,
	);
});
