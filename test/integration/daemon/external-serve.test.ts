// Ways an externally managed Serve could fail, all driven through a real daemon:
// - Conduit runs the Tailscale CLI, or writes the status file, at startup, on a settings
//   change, during preview discovery or at shutdown.
// - A paired browser loses its identity when Conduit restarts.
// - The mapping, PIN or backend goes away and an open socket, a new request or one already
//   let in but still sending its body still works.
// - Losing remote access also closes local access or somebody else's listener.
// - A stale, future-dated, malformed, writable, oversized or ambiguous status verifies.
// - A remote caller passes as local with `Host: localhost`, or a local one passes as remote.
// - A credential in the status file reaches a log line or Settings.
// The status source is a plain file and the fake CLI only records that it ran.
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import { connect as connectTcp } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { hashPin } from "../../../src/lib/auth.js";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import {
	type ForegroundDaemonHandle,
	startForegroundDaemon,
} from "../../../src/lib/domain/daemon/Layers/daemon-foreground.js";

const dns = "worker.example.ts.net";
const origin = `https://${dns}`;
const app = "https://laptop.example.ts.net";
const protocol = "conduit.paired.v1";
const remote = { host: dns, "x-forwarded-proto": "https" };
const secret = "hunter2-not-for-logs";

type Serve = Record<string, unknown>;
const mapping = (proxy: string, name = `${dns}:443`): Serve => ({
	TCP: { "443": { HTTPS: true } },
	Web: { [name]: { Handlers: { "/": { Proxy: proxy } } } },
});
const status = {
	BackendState: "Running",
	Self: { DNSName: `${dns}.` },
	CertDomains: [dns],
};

let dir: string;
let daemon: ForegroundDaemonHandle | undefined;
let sockets: WebSocket[];
const path = (name: string) => join(dir, name);
const publishRaw = (text: string) => {
	const next = path("serve-status.next");
	writeFileSync(next, text, { mode: 0o644 });
	renameSync(next, path("serve-status.json"));
};
const publish = (serve: Serve, extra: object = {}) =>
	publishRaw(
		JSON.stringify({
			observedAt: new Date().toISOString(),
			status,
			serve,
			...extra,
		}),
	);
const foreground = (port: number) => ({
	Foreground: { session: mapping(`http://127.0.0.1:${port}`) },
});
const start = async (port = 0) => {
	const first = port === 0;
	daemon = await startForegroundDaemon({
		configDir: path("config"),
		staticDir: dir,
		port,
		smartDefault: false,
		tlsEnabled: false,
		// Later starts read the saved PIN, or its absence.
		...(first && { pinHash: hashPin("4321") }),
		externalServe: { origin, statusFile: path("serve-status.json") },
	});
	return daemon;
};
const stop = async () => {
	await daemon?.stop();
	daemon = undefined;
};
const shown = async () => (await daemon?.getStatus())?.tailscaleServe;
const cliCalls = () =>
	existsSync(path("argv.log")) ? readFileSync(path("argv.log"), "utf8") : "";

function http(
	port: number,
	url: string,
	headers: Record<string, string>,
	body?: object,
) {
	return new Promise<{ status: number; text: string; cookie: string }>(
		(resolve, reject) => {
			const req = request(
				{
					host: "127.0.0.1",
					port,
					path: url,
					method: body ? "POST" : "GET",
					headers: { "content-type": "application/json", ...headers },
				},
				(res) => {
					let text = "";
					res.on("data", (chunk) => {
						text += chunk;
					});
					res.on("end", () =>
						resolve({
							status: res.statusCode ?? 0,
							text,
							cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "",
						}),
					);
				},
			);
			req.on("error", reject);
			req.end(body ? JSON.stringify(body) : undefined);
		},
	);
}
async function connect(
	port: number,
	offers: string[],
	headers: Record<string, string>,
) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/rpc`, offers, { headers });
	ws.on("error", () => {});
	sockets.push(ws);
	await Promise.race([
		once(ws, "open"),
		once(ws, "close").then(() => {
			throw new Error("refused");
		}),
	]);
	return ws;
}
let nextId = 0;
async function rpc(ws: WebSocket, tag: string, payload: object = {}) {
	const id = String(++nextId);
	const reply = new Promise<{ exit: { _tag: string; value: never } }>(
		(resolve) => {
			const receive = (data: WebSocket.RawData) => {
				const frame = JSON.parse(data.toString());
				if (String(frame.requestId) !== id) return;
				ws.off("message", receive);
				resolve(frame);
			};
			ws.on("message", receive);
		},
	);
	ws.send(
		JSON.stringify({
			_tag: "Request",
			id,
			tag,
			payload: { _tag: tag, ...payload },
			headers: [],
		}),
	);
	return reply;
}
async function signIn(port: number) {
	const own = { ...remote, origin };
	const { cookie } = await http(port, "/auth", own, { pin: "4321" });
	return connect(port, [], { ...own, cookie });
}
/** A sign-in that has been let in but hasn't sent its PIN yet. */
async function startSignIn(port: number) {
	const socket = connectTcp(port, "127.0.0.1");
	socket.on("error", () => {});
	let received = "";
	socket.on("data", (chunk) => {
		received += chunk;
	});
	const closed = once(socket, "close").then(() => received);
	socket.write(
		`POST /auth HTTP/1.1\r\nHost: ${dns}\r\nX-Forwarded-Proto: https\r\nOrigin: ${origin}\r\nContent-Type: application/json\r\nContent-Length: 14\r\nExpect: 100-continue\r\n\r\n`,
	);
	await once(socket, "data");
	// A later request being answered means the check on this one is over too.
	expect((await http(port, "/", remote)).status).toBe(302);
	return { closed };
}
const paired = { ...remote, origin: app };
type Device = { environmentId: string; credential: string };
async function pair(port: number, host: WebSocket): Promise<Device> {
	const invite = await rpc(host, "ManageEnvironment", {
		action: {
			kind: "invite",
			origin: app,
			rights: { interactive: false, administrative: false },
		},
	});
	const { environmentId, invitation } = invite.exit.value as {
		environmentId: string;
		invitation: string;
	};
	const reply = await http(port, "/environment/exchange", paired, {
		environmentId,
		invitation,
	});
	expect(reply.status).toBe(200);
	return { environmentId, credential: JSON.parse(reply.text).credential };
}
async function dial(port: number, device: Device) {
	const reply = await http(port, "/environment/ticket", paired, {
		...device,
		purpose: "rpc",
	});
	expect(reply.status).toBe(200);
	return connect(port, [protocol, JSON.parse(reply.text).ticket], paired);
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "conduit-external-serve-"));
	sockets = [];
	writeFileSync(path("index.html"), "<title>conduit</title>");
	writeFileSync(
		path("tailscale"),
		`#!/bin/sh\necho "$*" >>"\${0%/*}/argv.log"\nexit 1\n`,
		{ mode: 0o755 },
	);
	vi.stubEnv("CONDUIT_TAILSCALE_BIN", path("tailscale"));
	publish({});
});
afterEach(async () => {
	for (const ws of sockets) ws.terminate();
	await stop();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

it("pairs through a foreground mapping, reconnects after a restart and never runs the Tailscale CLI", async () => {
	const { port } = await start();
	expect(await shown()).toEqual({ error: expect.stringContaining("mapping") });
	expect((await http(port, "/", remote)).status).toBe(403);
	publish(foreground(port));
	const published = readFileSync(path("serve-status.json"), "utf8");
	await stop();
	await start(port);
	expect(await shown()).toEqual({ url: origin });
	const host = await signIn(port);
	const refused = await rpc(host, "SetTailscaleServe", { enabled: true });
	expect(refused.exit._tag).toBe("Failure");
	expect((await rpc(host, "GetStatus")).exit.value as object).toMatchObject({
		tailscaleServeAvailable: false,
		tailscaleServeEnabled: false,
		externalServe: { origin },
	});
	const device = await pair(port, host);
	expect((await rpc(await dial(port, device), "GetServerTime")).exit._tag).toBe(
		"Success",
	);
	expect(readFileSync(path("serve-status.json"), "utf8")).toBe(published);

	await stop();
	await start(port);
	expect((await rpc(await dial(port, device), "GetServerTime")).exit._tag).toBe(
		"Success",
	);
	await stop();
	expect(cliCalls()).toBe("");
});

it.each([
	["the mapping is withdrawn", () => publish({}), "no mapping"],
	[
		"another backend takes the mapping",
		(port: number) => publish(foreground(port + 1)),
		"127.0.0.1",
	],
	[
		"the PIN is removed",
		() =>
			sendRpcRequest(join(path("config"), "relay.sock"), {
				_tag: "SetPin",
				pin: null,
			}),
		"PIN",
	],
] as const)("closes remote access when %s", async (_name, change, reason) => {
	const other = createServer((_req, res) => res.end("untouched"));
	other.listen(0, "127.0.0.1");
	await once(other, "listening");
	const address = other.address();
	const otherPort = typeof address === "object" && address ? address.port : 0;
	try {
		const { port } = await start();
		publish(foreground(port));
		const host = await signIn(port);
		const device = await pair(port, host);
		const peer = await dial(port, device);
		const pending = await startSignIn(port);
		const closed = Promise.all([once(host, "close"), once(peer, "close")]);
		await change(port);
		await closed;
		expect(await pending.closed).toBe("HTTP/1.1 100 Continue\r\n\r\n");
		for (const [url, body] of [
			["/", undefined],
			["/auth", { pin: "4321" }],
			["/environment/ticket", { ...device, purpose: "rpc" }],
		] as const)
			expect((await http(port, url, paired, body)).status).toBe(403);
		await expect(connect(port, [], { ...remote, origin })).rejects.toThrow();
		expect((await http(port, "/health", {})).status).toBe(200);
		expect((await http(otherPort, "/", {})).text).toBe("untouched");
		await stop();
		await start(port);
		expect(await shown()).toEqual({ error: expect.stringContaining(reason) });
		expect(cliCalls()).toBe("");
	} finally {
		other.close();
	}
});

it("refuses every status it can't verify, and names the reason without quoting the file", async () => {
	const { port } = await start();
	const good = mapping(`http://127.0.0.1:${port}`);
	const home = () => http(port, "/health", remote);
	const at = (ms: number) => ({
		observedAt: new Date(Date.now() + ms).toISOString(),
	});
	publish(good);
	expect((await home()).status).toBe(200);
	const cases: Record<string, () => void> = {
		stale: () => publish(good, at(-61_000)),
		"future-dated": () => publish(good, at(30_000)),
		malformed: () => publishRaw(`{"${secret}`),
		oversized: () => publishRaw(JSON.stringify("x".repeat(1024 * 1024))),
		missing: () => rmSync(path("serve-status.json")),
		"writable by everyone": () => {
			publish(good);
			chmodSync(path("serve-status.json"), 0o666);
		},
		funnel: () => publish({ ...good, AllowFunnel: { [`${dns}:443`]: true } }),
		"foreground funnel": () =>
			publish({
				Foreground: {
					a: { ...good, AllowFunnel: { [`${dns}:443`]: true } },
				},
			}),
		"persistent and foreground": () =>
			publish({ ...good, ...foreground(port) }),
		"two foreground": () => publish({ Foreground: { a: good, b: good } }),
		"another name": () =>
			publish(mapping(`http://127.0.0.1:${port}`, "other.example.ts.net:443")),
		"another node": () =>
			publish(good, {
				status: { ...status, Self: { DNSName: "other.example.ts.net." } },
			}),
		"no certificate": () =>
			publish(good, { status: { ...status, CertDomains: [] } }),
		"logged out": () =>
			publish(good, { status: { ...status, BackendState: "NeedsLogin" } }),
		"plain HTTP": () => publish({ ...good, TCP: { "443": { HTTP: true } } }),
		"extra path": () =>
			publish({
				...good,
				Web: {
					[`${dns}:443`]: {
						Handlers: {
							"/": { Proxy: `http://127.0.0.1:${port}` },
							"/x": { Proxy: "http://127.0.0.1:1" },
						},
					},
				},
			}),
		"credentials in the target": () =>
			publish(mapping(`http://u:${secret}@127.0.0.1:${port}`)),
		"localhost target": () => publish(mapping(`http://localhost:${port}`)),
	};
	const admitted: string[] = [];
	for (const [name, change] of Object.entries(cases)) {
		change();
		if ((await home()).status !== 403) admitted.push(name);
		publish(good);
		expect((await home()).status, `restored after ${name}`).toBe(200);
	}
	expect(admitted).toEqual([]);

	publish(mapping(`http://u:${secret}@127.0.0.1:${port}`));
	await stop();
	await start(port);
	expect(await shown()).toHaveProperty("error");
	expect(JSON.stringify(await daemon?.getStatus())).not.toContain(secret);
	const log = path("config/daemon.log");
	if (existsSync(log)) expect(readFileSync(log, "utf8")).not.toContain(secret);
});

it("tells local requests from remote ones by what Serve adds, not by the Host header", async () => {
	const { port } = await start();
	const local = { host: `127.0.0.1:${port}` };
	expect((await http(port, "/health", local)).status).toBe(200);
	for (const headers of [
		{ host: "localhost", "x-forwarded-for": "100.64.0.9" },
		{ host: "localhost", "tailscale-user-login": "a@example.com" },
		{ host: "localhost", "x-forwarded-proto": "https" },
		{ host: dns },
		{ ...remote, "x-forwarded-host": "localhost" },
	])
		expect((await http(port, "/health", headers)).status).toBe(403);
	publish(foreground(port));
	expect((await http(port, "/health", remote)).status).toBe(200);
	expect(
		(await http(port, "/health", { ...remote, host: "other.example.ts.net" }))
			.status,
	).toBe(403);
	expect((await http(port, "/health", { host: dns })).status).toBe(403);
});
