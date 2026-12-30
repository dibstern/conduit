// A hub and a worker, both real daemons behind a stand-in Tailscale CLI.
//
// Ways this can go wrong, each of which must fail closed:
// - An inventory the owner hasn't approved, or an origin outside the approved ones, gets a grant.
// - The file widens its own allowed origins after approval.
// - Another account can write the file, or it is missing, malformed, or names a machine twice.
// - An expired, reused, forged or borrowed challenge or grant is accepted.
// - A grant for one worker, app origin or browser works for another.
// - The pool's access exceeds what the worker allows this hub.
// - A revoked browser enrolls again on its own, say by respelling its cookie, or a different one can't.
// - A different machine takes over an approved hostname, or one that an approved worker left.
// - A refused enrollment disconnects or changes anybody else.
// - A paired device, a CLI caller or a signed-out browser manages the pool.
// - Turning trust off on the worker still admits the hub.
// - Removing the pool changes the key that workers already trust.
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { hashPin } from "../../../src/lib/auth.js";
import {
	type EnrollFrom,
	formatEnrollFrom,
	matchesOrigin,
	type PoolWorker,
	parseEnrollFrom,
	type WorkerPool,
	type WorkerPoolAction,
} from "../../../src/lib/contracts/worker-pool.js";
import { startForegroundDaemon } from "../../../src/lib/domain/daemon/Layers/daemon-foreground.js";
import {
	newSigningKey,
	openGrant,
	signGrant,
} from "../../../src/lib/server/enrollment.js";

const dns = "pool.example.ts.net";
const PIN = "4321";
const read = { interactive: false, administrative: false };
const talk = { interactive: true, administrative: false };
// Both daemons share this node, so `serve status` lists every port mapped so far.
const fake = `#!/bin/sh
ports="\${0%/*}/ports"
if [ "$1" = status ]; then
	echo '{"BackendState":"Running","Self":{"DNSName":"${dns}."},"CertDomains":["${dns}"]}'
elif [ "$2" = status ]; then
	tcp= web= comma=
	for port in $(sort -u "$ports"); do
		tcp="$tcp$comma\\"$port\\":{\\"HTTPS\\":true}"
		web="$web$comma\\"${dns}:$port\\":{\\"Handlers\\":{\\"/\\":{\\"Proxy\\":\\"http://127.0.0.1:$port\\"}}}"
		comma=,
	done
	echo "{\\"TCP\\":{$tcp},\\"Web\\":{$web}}"
else
	for proxy; do :; done
	echo "\${proxy##*:}" >>"$ports"
fi`;

const digest = (value: string) =>
	createHash("sha256").update(value).digest("base64url");

type Daemon = Awaited<ReturnType<typeof startForegroundDaemon>>;
let dir: string;
let inventory: string;
const daemons = new Set<Daemon>();
const sockets: WebSocket[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "conduit-pool-"));
	inventory = join(dir, "workers.json");
	writeFileSync(join(dir, "ports"), "");
	writeFileSync(join(dir, "tailscale"), fake, { mode: 0o755 });
	vi.stubEnv("CONDUIT_TAILSCALE_BIN", join(dir, "tailscale"));
});
afterEach(async () => {
	vi.restoreAllMocks();
	for (const socket of sockets.splice(0)) socket.terminate();
	for (const daemon of daemons) await daemon.stop();
	daemons.clear();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

async function start(name: string, enrollFrom?: EnrollFrom | null, port = 0) {
	const daemon = await startForegroundDaemon({
		configDir: join(dir, name),
		staticDir: dir,
		port,
		smartDefault: false,
		tlsEnabled: false,
		tailscaleServe: true,
		pinHash: hashPin(PIN),
		...(enrollFrom !== undefined && { enrollFrom }),
	});
	daemons.add(daemon);
	return {
		port: daemon.port,
		origin: `https://${dns}:${daemon.port}`,
		stop: async () => {
			daemons.delete(daemon);
			await daemon.stop();
		},
	};
}
type Host = Awaited<ReturnType<typeof start>>;

function http(
	{ port }: Host,
	path: string,
	from: string,
	body?: object,
	method = body ? "POST" : "GET",
) {
	return new Promise<{ status: number; text: string; cookie: string }>(
		(resolve, reject) => {
			const req = request(
				{
					host: "127.0.0.1",
					port,
					path,
					method,
					headers: {
						host: `${dns}:${port}`,
						"x-forwarded-proto": "https",
						origin: from,
						"content-type": "application/json",
					},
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
			req.end(body && JSON.stringify(body));
		},
	);
}

async function connect(
	{ port }: Host,
	from: string,
	{ offers = [], cookie }: { offers?: string[]; cookie?: string },
) {
	const socket = new WebSocket(`ws://127.0.0.1:${port}/rpc`, offers, {
		headers: {
			host: `${dns}:${port}`,
			"x-forwarded-proto": "https",
			origin: from,
			...(cookie && { cookie }),
		},
	});
	sockets.push(socket);
	await once(socket, "open");
	return socket;
}

let nextId = 0;
async function rpc(socket: WebSocket, tag: string, payload: object) {
	const id = String(++nextId);
	const reply = new Promise<{
		exit: { _tag: string; value: never };
	}>((resolve, reject) => {
		const closed = () => reject(new Error("closed before RPC reply"));
		const receive = (data: WebSocket.RawData) => {
			const frame = JSON.parse(data.toString());
			if (String(frame.requestId) !== id) return;
			socket.off("message", receive);
			socket.off("close", closed);
			resolve(frame);
		};
		socket.once("close", closed);
		socket.on("message", receive);
	});
	socket.send(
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

/** A signed-in browser at one machine. */
async function signIn(host: Host) {
	const { cookie } = await http(host, "/auth", host.origin, { pin: PIN });
	expect(cookie).toBeTruthy();
	const socket = await connect(host, host.origin, { cookie });
	const ask = async (tag: string, action: object) => {
		const { exit } = await rpc(socket, tag, { action });
		if (exit._tag !== "Success") throw new Error(JSON.stringify(exit));
		return exit.value;
	};
	return {
		id: digest(cookie),
		cookie,
		devices: (action: object) => ask("ManageEnvironment", action),
		pool: (action: WorkerPoolAction): Promise<WorkerPool> =>
			ask("ManageWorkerPool", action),
	};
}
type Browser = Awaited<ReturnType<typeof signIn>>;

const writeInventory = (value: unknown) =>
	writeFileSync(inventory, JSON.stringify(value), { mode: 0o600 });

/** Asks the worker for a challenge, as the hub's page does. */
async function challenge(worker: Host, hub: Host) {
	const reply = await http(worker, "/environment/enroll", hub.origin, {});
	expect(reply.status).toBe(200);
	const { environmentId, challenge: secret } = JSON.parse(reply.text);
	return { environmentId, secret } as { environmentId: string; secret: string };
}
const exchange = (worker: Host, from: string, proof: object) =>
	http(worker, "/environment/exchange", from, proof);

async function enroll(browser: Browser, worker: Host, hub: Host) {
	const { environmentId, secret } = await challenge(worker, hub);
	const { grant } = await browser.pool({
		kind: "enroll",
		environmentId,
		challenge: digest(secret),
	});
	const proof = { environmentId, challenge: secret, grant };
	const reply = await exchange(worker, hub.origin, proof);
	return { proof, reply };
}

/** A hub with an approved pool holding one worker that trusts it. */
async function pair(rights = read, ceiling = read) {
	const hub = await start("hub");
	const browser = await signIn(hub);
	const { authority } = await browser.pool({ kind: "list" });
	const trust = { ...authority, rights: ceiling };
	const worker = await start("worker", trust);
	const { environmentId } = await challenge(worker, hub);
	const entry: PoolWorker = {
		workerId: "i-1",
		environmentId,
		name: "Builder",
		origin: worker.origin,
	};
	const file = { origins: [worker.origin], workers: [entry] };
	writeInventory(file);
	const approve = () =>
		browser.pool({
			kind: "approve",
			source: inventory,
			origins: file.origins,
			rights,
		});
	return { hub, browser, trust, worker, entry, file, approve };
}

it("adds an approved worker once, for one browser, until it is revoked", async () => {
	const { hub, browser, worker, entry, approve } = await pair(talk, read);
	const { environmentId } = entry;

	// Reading the inventory approves nothing.
	const preview = await browser.pool({ kind: "preview", source: inventory });
	expect(preview).toMatchObject({
		pool: null,
		preview: { source: inventory, origins: [worker.origin], workers: [entry] },
	});
	await expect(enroll(browser, worker, hub)).rejects.toThrow(
		"isn't in the approved pool",
	);

	const approved = await approve();
	expect(approved.pool).toMatchObject({
		source: inventory,
		workers: [{ ...entry, state: "approved" }],
	});
	const state = join(dir, "hub", "worker-pool.json");
	expect(statSync(state).mode & 0o777).toBe(0o600);

	const { proof, reply } = await enroll(browser, worker, hub);
	const device = JSON.parse(reply.text);
	// The pool asked for more than this worker lets the hub grant.
	expect(device).toMatchObject({
		environmentId,
		origin: hub.origin,
		rights: { interactive: false, administrative: false, files: false },
	});
	expect(readFileSync(state, "utf8")).not.toContain(device.credential);

	const ticket = async () => {
		const answer = await http(worker, "/environment/ticket", hub.origin, {
			environmentId,
			credential: device.credential,
			purpose: "rpc",
		});
		return { status: answer.status, ...JSON.parse(answer.text || "{}") };
	};
	const dial = async () =>
		connect(worker, hub.origin, {
			offers: ["conduit.paired.v1", (await ticket()).ticket],
		});
	const paired = await dial();
	expect((await rpc(paired, "GetActivity", {})).exit._tag).toBe("Success");

	// A paired device can't manage the pool of the machine it reached.
	expect(
		JSON.stringify(
			await rpc(paired, "ManageWorkerPool", { action: { kind: "list" } }),
		),
	).toContain("environment-forbidden");

	// Used once. Refusals leave the live connection alone.
	expect((await exchange(worker, hub.origin, proof)).status).toBe(403);
	for (const grant of ["", ".", "a.b", `${proof.grant}x`, "é.é"])
		expect(
			(await exchange(worker, hub.origin, { ...proof, grant })).status,
		).toBe(403);
	expect((await rpc(paired, "GetActivity", {})).exit._tag).toBe("Success");

	// The owner of the worker revokes it. The same browser can't come back by itself.
	const owner = await signIn(worker);
	const {
		grants,
		enrollFrom,
	}: { grants: { grantId: string }[]; enrollFrom: string } =
		await owner.devices({ kind: "list" });
	expect(enrollFrom).toBe(hub.origin);
	expect(grants).toHaveLength(1);
	const closed = once(paired, "close");
	await owner.devices({ kind: "revoke", grantId: grants[0]?.grantId });
	await closed;
	expect((await ticket()).status).toBe(403);
	expect((await enroll(browser, worker, hub)).reply.status).toBe(403);
	// Its cookie spelled another way would make it look like a new browser.
	const [name, value = ""] = browser.cookie.split("=");
	await expect(
		connect(hub, hub.origin, { cookie: `${name}=${value.toUpperCase()}` }),
	).rejects.toThrow("socket hang up");
	// A fresh sign-in with the hub's PIN is a new browser.
	expect((await enroll(await signIn(hub), worker, hub)).reply.status).toBe(200);
});

it("refuses a grant that is late, forged, or meant for something else", async () => {
	const { hub, browser, worker, entry, approve, trust } = await pair();
	await approve();
	const { environmentId } = entry;
	const forge = async (change: object, key = newSigningKey()) => {
		const { secret } = await challenge(worker, hub);
		const grant = signGrant(key, {
			purpose: "conduit.enroll.v1",
			environmentId,
			worker: worker.origin,
			app: hub.origin,
			browser: browser.id,
			challenge: digest(secret),
			rights: read,
			...change,
		});
		return (
			await exchange(worker, hub.origin, {
				environmentId,
				challenge: secret,
				grant,
			})
		).status;
	};
	const { key } = JSON.parse(
		readFileSync(join(dir, "hub", "worker-pool.json"), "utf8"),
	);
	expect(await forge({})).toBe(403);
	for (const change of [
		{ purpose: "conduit.other.v1" },
		{ environmentId: "2f4a4fd0-6f3f-4a7e-9d86-1f0f43d3a001" },
		{ worker: "https://other.example.ts.net" },
		{ app: worker.origin },
		{ challenge: digest("another") },
		{ rights: null },
	])
		expect(await forge(change, key)).toBe(403);
	// The same forgery with nothing wrong works, so each refusal above had its own cause.
	expect(await forge({}, key)).toBe(200);

	// Someone who saw the grant in transit doesn't have the challenge.
	const seen = await challenge(worker, hub);
	const { grant } = await browser.pool({
		kind: "enroll",
		environmentId,
		challenge: digest(seen.secret),
	});
	const stolen = await challenge(worker, hub);
	for (const secret of [digest(seen.secret), stolen.secret, "", "1.2.3"])
		expect(
			(
				await exchange(worker, hub.origin, {
					environmentId,
					challenge: secret,
					grant,
				})
			).status,
		).toBe(403);
	const late = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
	const proof = { environmentId, challenge: seen.secret, grant };
	expect((await exchange(worker, hub.origin, proof)).status).toBe(403);
	late.mockRestore();
	// Only the trusted app's pages may ask, and only with its own origin.
	for (const from of [
		"https://other.example.ts.net",
		worker.origin,
		"null",
		hub.origin.replace("https", "http"),
	]) {
		expect((await http(worker, "/environment/enroll", from, {})).status).toBe(
			403,
		);
		expect((await exchange(worker, from, proof)).status).toBe(403);
	}
	expect((await exchange(worker, hub.origin, proof)).status).toBe(200);

	// Changing the trusted key, or turning trust off, refuses new browsers.
	await worker.stop();
	const rekeyed = await start(
		"worker",
		{ ...trust, key: newSigningKey().x },
		worker.port,
	);
	expect((await enroll(browser, rekeyed, hub)).reply.status).toBe(403);
	await rekeyed.stop();
	const kept = await start("worker", undefined, worker.port);
	expect((await http(kept, "/environment/enroll", hub.origin, {})).status).toBe(
		200,
	);
	await kept.stop();
	const closed = await start("worker", null, worker.port);
	expect(
		(await http(closed, "/environment/enroll", hub.origin, {})).status,
	).toBe(403);
});

it("keeps the approval to the origins and identities the owner saw", async () => {
	const { hub, browser, worker, entry, file, approve } = await pair();
	const { authority } = await approve();
	const list = async () => (await browser.pool({ kind: "list" })).pool;
	const states = async () =>
		(await list())?.workers.map(({ workerId, state }) => [workerId, state]);
	const other: PoolWorker = {
		workerId: "i-2",
		environmentId: "2f4a4fd0-6f3f-4a7e-9d86-1f0f43d3a002",
		name: "Elsewhere",
		origin: "https://elsewhere.example.ts.net",
	};
	const self = { ...other, workerId: "hub", origin: hub.origin };

	// The file can't widen what was approved, and the hub never lists itself.
	writeInventory({
		origins: [...file.origins, other.origin, hub.origin],
		workers: [entry, other, { ...self, environmentId: crypto.randomUUID() }],
	});
	expect(await states()).toEqual([
		["i-1", "approved"],
		["i-2", "outside"],
	]);
	await expect(
		browser.pool({
			kind: "enroll",
			environmentId: other.environmentId,
			challenge: digest("x"),
		}),
	).rejects.toThrow("isn't in the approved pool");
	await expect(approve()).rejects.toThrow("Remove the current pool first");

	// A different machine at the approved hostname.
	await worker.stop();
	const replacement = await start(
		"replacement",
		{ ...authority, rights: read },
		worker.port,
	);
	const { environmentId } = await challenge(replacement, hub);
	expect(environmentId).not.toBe(entry.environmentId);
	const changed = { ...entry, environmentId };
	writeInventory({ ...file, workers: [changed] });
	expect(await states()).toEqual([["i-1", "changed"]]);
	await expect(enroll(browser, replacement, hub)).rejects.toThrow(
		"isn't in the approved pool",
	);
	for (const stale of [entry, { ...changed, name: "Renamed" }, other])
		await expect(
			browser.pool({ kind: "approveWorker", worker: stale }),
		).rejects.toThrow("changed again");
	await browser.pool({ kind: "approveWorker", worker: changed });
	expect(await states()).toEqual([["i-1", "approved"]]);
	expect((await enroll(browser, replacement, hub)).reply.status).toBe(200);
	// The one it replaced is now the stranger.
	writeInventory(file);
	expect(await states()).toEqual([["i-1", "changed"]]);

	// An unreadable source is reported, and grants nothing while it lasts.
	const refused = async () => {
		const pool = await list();
		expect(pool?.workers).toEqual([]);
		return pool?.error;
	};
	for (const bad of [
		"nonsense",
		{ ...file, workers: [entry, { ...other, origin: entry.origin }] },
		{ ...file, workers: [entry, { ...other, workerId: entry.workerId }] },
		{ ...file, workers: [{ ...entry, origin: "http://pool.example.ts.net" }] },
		{ ...file, workers: [{ ...entry, environmentId: "i-1" }] },
		{ ...file, origins: [] },
		{ ...file, origins: ["https://*.ts.net"] },
		{ ...file, origins: ["https://*.example.ts.net/x"] },
		{ ...file, origins: ["https://a.*.ts.net"] },
		{ ...file, origins: ["https://*-*.example.ts.net"] },
	]) {
		writeInventory(bad);
		expect(await refused()).toContain("expected format");
	}
	writeInventory(file);
	chmodSync(inventory, 0o666);
	expect(await refused()).toContain("only its owner may write to it");
	rmSync(inventory);
	expect(await refused()).toContain("can't open the inventory file");

	// Workers were configured with this key, so it outlives the pool.
	const removed = await browser.pool({ kind: "remove" });
	expect(removed).toEqual({ authority, pool: null });
	writeInventory({ ...file, origins: ["https://*.example.ts.net"] });
	await expect(approve()).rejects.toThrow("allowed origins changed");

	const state = join(dir, "hub", "worker-pool.json");
	writeFileSync(state, "{");
	await expect(browser.pool({ kind: "list" })).rejects.toThrow(
		"can't read its saved worker pool",
	);
	expect(readFileSync(state, "utf8")).toBe("{");
});

it("remembers the address a worker moved away from", async () => {
	const { browser, entry } = await pair();
	const moved = { ...entry, origin: "https://moved.example.ts.net" };
	const stranger: PoolWorker = {
		workerId: "i-2",
		environmentId: "2f4a4fd0-6f3f-4a7e-9d86-1f0f43d3a002",
		name: "Stranger",
		origin: entry.origin,
	};
	const origins = [entry.origin, moved.origin];
	const states = async (...workers: PoolWorker[]) => {
		writeInventory({ origins, workers });
		const { pool } = await browser.pool({ kind: "list" });
		return pool?.workers.map(({ state }) => state);
	};
	writeInventory({ origins, workers: [entry] });
	await browser.pool({
		kind: "approve",
		source: inventory,
		origins,
		rights: read,
	});

	expect(await states(moved)).toEqual(["changed"]);
	await browser.pool({ kind: "approveWorker", worker: moved });
	expect(await states(moved, stranger)).toEqual(["approved", "changed"]);
	await expect(
		browser.pool({
			kind: "enroll",
			environmentId: stranger.environmentId,
			challenge: digest("x"),
		}),
	).rejects.toThrow("isn't in the approved pool");

	// Approving the stranger leaves the moved worker alone, and the old pairing retired.
	await browser.pool({ kind: "approveWorker", worker: stranger });
	expect(await states(moved, stranger)).toEqual(["approved", "approved"]);
	expect(await states(entry)).toEqual(["changed"]);
});

it("matches one machine name in the owner's own tailnet", () => {
	const pattern = "https://worker-*.example.ts.net";
	expect(matchesOrigin(pattern, "https://worker-7.example.ts.net")).toBe(true);
	for (const origin of [
		"https://worker-.example.ts.net",
		"https://worker-7.other.ts.net",
		"https://worker-7.example.ts.net:8443",
		"https://worker-7.evil.example.ts.net",
		"https://other.example.ts.net",
	])
		expect(matchesOrigin(pattern, origin)).toBe(false);
	const ported = "https://*.example.ts.net:8443";
	expect(matchesOrigin(ported, "https://a.example.ts.net:8443")).toBe(true);
	expect(matchesOrigin(ported, "https://a.example.ts.net")).toBe(false);
});

it("round-trips the text a worker is configured with, and refuses anything else", () => {
	const { x: key } = newSigningKey();
	const origin = "https://hub.example.ts.net:8443";
	const text = formatEnrollFrom({ origin, key, rights: read });
	expect(text).toBe(`${origin}#key=${key}`);
	expect(parseEnrollFrom(text)).toMatchObject({ origin, key, rights: read });
	const wide = formatEnrollFrom({ origin, key, rights: talk });
	expect(parseEnrollFrom(wide)?.rights).toMatchObject({
		interactive: true,
		terminalWrite: true,
		administrative: false,
	});
	for (const bad of [
		"",
		origin,
		`${origin}#key=short`,
		`http://hub.example.ts.net#key=${key}`,
		`https://hub.example.com#key=${key}`,
		`${text}&rights=everything`,
		`${text}&rights=toString`,
		`${text}&scope=all`,
	])
		expect(parseEnrollFrom(bad)).toBeUndefined();
	expect(openGrant("not a key", "a.b")).toBeUndefined();
});
