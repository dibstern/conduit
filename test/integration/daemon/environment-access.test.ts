// T3 Code's concurrent redemption, scope coverage and redaction cases, exercised
// through the real Conduit HTTP and RPC boundaries. See third-party-notices.txt.
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { hashPin } from "../../../src/lib/auth.js";
import { WsRpcGroup } from "../../../src/lib/contracts/ws-rpc.js";
import { startForegroundDaemon } from "../../../src/lib/domain/daemon/Layers/daemon-foreground.js";
import { WS_PROTOCOL_VERSION } from "../../../src/lib/shared-types.js";
import { verifyShell } from "./environment-shell.js";

const dns = "b.example.ts.net";
const origin = "https://a.example.ts.net:4242";
const protocol = "conduit.paired.v1";
const rights = { interactive: false, administrative: false };
// A shell script, because the daemon runs it twice per paired request and starting Node each time took most of this test.
const fake = `#!/bin/sh
file="\${0%/*}/serve.json"
if [ "$1" = status ]; then
	echo '{"BackendState":"Running","Self":{"DNSName":"${dns}."},"CertDomains":["${dns}"]}'
elif [ "$2" = status ]; then
	cat "$file"
else
	for proxy; do :; done
	port="\${proxy##*:}"
	echo '{"TCP":{"'"$port"'":{"HTTPS":true}},"Web":{"${dns}:'"$port"'":{"Handlers":{"/":{"Proxy":"'"$proxy"'"}}}}}' >"$file"
fi`;

let nextId = 0;
async function rpc(
	ws: WebSocket,
	tag: string,
	payload: object = { _tag: tag },
) {
	const id = String(++nextId);
	const result = new Promise<string>((resolve, reject) => {
		const receive = (data: WebSocket.RawData) => {
			const frame = JSON.parse(data.toString());
			if (String(frame.requestId) !== id) return;
			ws.off("message", receive);
			ws.off("close", closed);
			resolve(data.toString());
		};
		const closed = () => reject(new Error("closed before RPC reply"));
		ws.once("close", closed);
		ws.on("message", receive);
	});
	ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
	return JSON.parse(await result);
}

it("admits only the paired origin, consumes secrets once and invalidates the live grant", async () => {
	const dir = mkdtempSync(join(tmpdir(), "conduit-pair-"));
	const file = join(dir, "serve.json");
	const bin = join(dir, "tailscale");
	writeFileSync(file, "{}");
	writeFileSync(bin, fake, { mode: 0o755 });
	vi.stubEnv("CONDUIT_TAILSCALE_BIN", bin);
	const start = (port: number) =>
		startForegroundDaemon({
			configDir: join(dir, "config"),
			staticDir: dir,
			port,
			smartDefault: false,
			tlsEnabled: false,
			tailscaleServe: true,
			pinHash: hashPin("4321"),
		});
	const sockets: WebSocket[] = [];
	let daemon = await start(0);
	try {
		const port = daemon.port;
		const headers = { host: `${dns}:${port}`, "x-forwarded-proto": "https" };
		const own = `https://${headers.host}`;
		function http(
			path: string,
			body?: object,
			from = origin,
			method = body ? "POST" : "GET",
		) {
			return new Promise<{
				status: number;
				text: string;
				allow?: string | undefined;
				cookie?: string | undefined;
			}>((resolve, reject) => {
				const encoded =
					body && "ticket" in body
						? new URLSearchParams({ ticket: String(body.ticket) })
						: undefined;
				const req = request(
					{
						host: "127.0.0.1",
						port,
						path,
						method,
						headers: {
							...headers,
							...(from ? { origin: from } : {}),
							"content-type": encoded
								? "application/x-www-form-urlencoded"
								: "application/json",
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
								allow: res.headers["access-control-allow-origin"],
								cookie: res.headers["set-cookie"]?.[0]?.split(";")[0],
							}),
						);
					},
				);
				req.on("error", reject);
				req.end(
					encoded?.toString() ?? (body ? JSON.stringify(body) : undefined),
				);
			});
		}
		const connect = async (
			from: string,
			offers: string[],
			cookie?: string,
			path = "/rpc",
		) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, offers, {
				headers: { ...headers, origin: from, ...(cookie ? { cookie } : {}) },
			});
			sockets.push(ws);
			await once(ws, "open");
			return ws;
		};
		const login = await http("/auth", { pin: "4321" }, own);
		expect(login.cookie).toBeTruthy();
		const host = await connect(own, [], login.cookie);
		const manage = async (action: object) => {
			const reply = await rpc(host, "ManageEnvironment", {
				_tag: "ManageEnvironment",
				action,
			});
			expect(reply.exit?._tag).toBe("Success");
			return reply.exit.value;
		};
		const descriptor = "/environment/descriptor",
			exchange = "/environment/exchange",
			tickets = "/environment/ticket";
		expect((await http(descriptor)).status).toBe(403);
		for (const action of [
			{ kind: "invite", origin: own, rights },
			{ kind: "invite", origin: "http://bad.example.ts.net", rights },
			{ kind: "revoke", grantId: "missing" },
		]) {
			const rejected = await rpc(host, "ManageEnvironment", {
				_tag: "ManageEnvironment",
				action,
			});
			expect(rejected.exit._tag).toBe("Failure");
		}
		// A portable invitation authorizes only a matching redemption. No public descriptor.
		const portable = await manage({
			kind: "invite",
			rights: { ...rights, terminalRead: true, files: true },
		});
		const proof = {
			environmentId: portable.environmentId,
			invitation: portable.invitation,
		};
		const otherApp = "https://new.example.ts.net:9876";
		for (const invalid of [
			own,
			"https://new.other.ts.net",
			"null",
			"http://new.example.ts.net",
			"https://new.example.ts.net.evil.test",
		]) {
			expect((await http(exchange, proof, invalid)).status).toBe(403);
		}
		expect((await http(descriptor, undefined, otherApp)).status).toBe(403);
		expect((await http(tickets, undefined, otherApp, "OPTIONS")).status).toBe(
			403,
		);
		expect((await http(exchange, undefined, otherApp, "OPTIONS")).allow).toBe(
			otherApp,
		);
		expect((await http(descriptor, proof, otherApp)).allow).toBe(otherApp);
		expect(
			(await http(descriptor, { ...proof, invitation: "incorrect" }, otherApp))
				.status,
		).toBe(403);
		const device = JSON.parse((await http(exchange, proof, otherApp)).text);
		expect(device).toMatchObject({
			origin: otherApp,
			rights: { terminalRead: true, files: true },
		});
		expect((await http(exchange, proof, origin)).status).toBe(403);
		const access = {
			environmentId: proof.environmentId,
			credential: device.credential,
			purpose: "rpc",
		};
		expect(
			(await http(tickets, access, otherApp.replace("9876", "9877"))).status,
		).toBe(403);
		const allowed = JSON.parse((await http(tickets, access, otherApp)).text);
		const limited = await connect(otherApp, [protocol, allowed.ticket]);
		const failure = await rpc(limited, "SetPin", {
			_tag: "SetPin",
			pin: "8787",
		});
		expect(JSON.stringify(failure)).toContain("environment-forbidden");
		await manage({ kind: "revoke", grantId: device.grantId });
		const invite = await manage({ kind: "invite", origin, rights });
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301000);
		try {
			expect(
				(
					await http(exchange, {
						environmentId: invite.environmentId,
						invitation: invite.invitation,
					})
				).status,
			).toBe(403);
		} finally {
			clock.mockRestore();
		}
		const replacement = await manage({ kind: "invite", origin, rights });
		const { environmentId, invitation } = replacement;
		expect(invitation).toBeTruthy();
		const info = await http(descriptor);
		expect(info.allow).toBe(origin);
		expect(JSON.parse(info.text)).toMatchObject({
			environmentId,
			protocolVersion: WS_PROTOCOL_VERSION,
		});
		for (const invalid of [
			"",
			"null",
			`${origin}0`,
			origin.replace("https", "http"),
			"https://c.example.ts.net",
		]) {
			expect(
				(await http(exchange, { environmentId, invitation }, invalid)).status,
			).toBe(403);
		}
		expect(
			(await http(exchange, { environmentId: "wrong", invitation })).status,
		).toBe(403);
		expect((await http(exchange, undefined, origin, "OPTIONS")).allow).toBe(
			origin,
		);
		const replies = await Promise.all(
			Array.from({ length: 8 }, () =>
				http(exchange, { environmentId, invitation }),
			),
		);
		expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
		const { credential, grantId } = JSON.parse(
			replies.find((r) => r.status === 200)?.text ?? "{}",
		);
		expect(credential).toBeTruthy();
		const list = JSON.stringify(await manage({ kind: "list" }));
		expect(list).not.toContain(invitation);
		expect(list).not.toContain(credential);
		expect(list).toContain(grantId);
		const issue = () =>
			http(tickets, { environmentId, credential, purpose: "rpc" });
		const dial = async () => {
			const response = await issue();
			expect(response.status).toBe(200);
			const offers = [protocol, JSON.parse(response.text).ticket];
			const socket = await connect(origin, offers);
			expect(socket.protocol).toBe(protocol);
			await expect(connect(origin, offers)).rejects.toThrow();
			return socket;
		};
		await expect(connect(origin, [], login.cookie)).rejects.toThrow();
		await expect(connect(own, [protocol], login.cookie)).rejects.toThrow();
		const short = JSON.parse((await issue()).text).ticket;
		const lapse = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16000);
		try {
			await expect(connect(origin, [protocol, short])).rejects.toThrow();
		} finally {
			lapse.mockRestore();
		}
		const peer = await dial();
		const draft = { key: { draft: "pair-draft" }, id: "item" };
		const review = {
			_tag: "AddDraftReview",
			...draft,
			review: {
				folder: "project",
				path: "same.txt",
				side: "additions",
				lines: { start: 1, end: 1 },
				excerpt: "+hello",
				text: "Check this",
			},
		};
		const remove = { _tag: "RemoveDraftAttachment", ...draft };
		for (const payload of [
			{
				_tag: "AddDraftAttachment",
				...draft,
				name: "paired.txt",
				mime: "text/plain",
				dataUrl: "data:text/plain;base64,YQ==",
			},
			review,
			remove,
		]) {
			expect(JSON.stringify(await rpc(peer, payload._tag, payload))).toContain(
				"environment-forbidden",
			);
		}
		expect((await rpc(peer, "SubscribeShell", {}))._tag).toBe("Chunk");
		expect((await rpc(peer, "GetServerTime")).exit._tag).toBe("Success");
		for (const name of [
			"GetStatus",
			"SubscribeDaemonSettings",
			"ManageEnvironment",
			"GetProjects",
		]) {
			const payload =
				name === "ManageEnvironment"
					? { _tag: name, action: { kind: "list" } }
					: name.startsWith("Subscribe")
						? {}
						: { _tag: name };
			expect(JSON.stringify(await rpc(peer, name, payload))).toContain(
				"environment-forbidden",
			);
		}
		for (const [name, payload] of [
			[
				"CreateSession",
				{
					_tag: "CreateSession",
					projectSlug: "missing",
					originId: "launch",
					permissionMode: "ask",
				},
			],
			[
				"GenerateRecap",
				{
					_tag: "GenerateRecap",
					sessionId: "missing",
					turnId: "turn",
					scope: "whole",
				},
			],
			["GetFileList", { _tag: "GetFileList", projectSlug: "missing" }],
			["SubscribePtys", { projectSlug: "missing" }],
			["SubscribeProjectSettings", { projectSlug: "missing" }],
		] as const)
			expect(JSON.stringify(await rpc(peer, name, payload))).toContain(
				"environment-forbidden",
			);
		const viewer = "/browser-stream?tabId=tab-one&viewer=full&format=5";
		const resource = (purpose: string) =>
			http(tickets, { environmentId, credential, purpose });
		expect((await resource(viewer)).status).toBe(403);
		const hash = "a".repeat(64);
		const attachment = `/environment/attachment/project/${hash}`;
		const page = `/environment/page/project/${hash}/another-build`;
		const authorization = async (path: string) => {
			const issued = await resource(path);
			expect(issued.status).toBe(200);
			return JSON.parse(issued.text).ticket as string;
		};
		expect((await http(attachment)).status).toBe(403);
		expect((await http(attachment, {})).status).toBe(403);
		const onceOnly = await authorization(attachment);
		expect((await http(attachment, { ticket: onceOnly })).status).toBe(404);
		expect((await http(attachment, { ticket: onceOnly })).status).toBe(403);
		expect(
			(
				await http(`${attachment}b`, {
					ticket: await authorization(attachment),
				})
			).status,
		).toBe(403);
		expect(
			(
				await http(attachment.replace("project", "other"), {
					ticket: await authorization(attachment),
				})
			).status,
		).toBe(403);
		expect(
			(await http(page, { ticket: await authorization(attachment) })).status,
		).toBe(403);
		expect(
			(await http(page, { ticket: await authorization(page) })).status,
		).toBe(404);
		await expect(
			connect(origin, [protocol, await authorization(attachment)]),
		).rejects.toThrow();
		const old = JSON.parse((await issue()).text).ticket;
		const closed = once(peer, "close");
		await manage({
			kind: "change",
			grantId,
			rights: { ...rights, interactive: true },
		});
		await closed;
		await expect(connect(origin, [protocol, old])).rejects.toThrow();
		for (const wrong of [
			viewer.replace("one", "two"),
			viewer.replace("full", "mini"),
			"/rpc",
		]) {
			await expect(
				connect(
					origin,
					[protocol, await authorization(viewer)],
					undefined,
					wrong,
				),
			).rejects.toThrow();
		}
		const oldViewer = await authorization(viewer);
		const elevated = await dial();
		const { slug } = await daemon.addProject(dir);
		const settings = await rpc(elevated, "SubscribeProjectSettings", {
			projectSlug: slug,
		});
		expect(settings._tag).toBe("Chunk");
		const defaults = settings.values[0].rows.map(
			(row: { _tag: string }) => row._tag,
		);
		expect(defaults).toContain("defaultPermissionMode");
		expect(defaults).toContain("defaultModel");
		expect(defaults).not.toContain("claudeSettings");
		expect(defaults).not.toContain("terminalKeys");
		for (const payload of [review, remove]) {
			expect(
				(await rpc(elevated, payload._tag, { ...payload, projectSlug: slug }))
					.exit,
			).toMatchObject({ _tag: "Success" });
		}
		expect(
			JSON.stringify(await rpc(elevated, "GetStatus", { _tag: "GetStatus" })),
		).toContain("environment-forbidden");
		const disconnected = once(elevated, "close");
		await manage({
			kind: "change",
			grantId,
			rights: { ...rights, administrative: true },
		});
		await disconnected;
		const admin = await dial();
		expect(
			(await rpc(admin, "GetStatus", { _tag: "GetStatus" })).exit._tag,
		).toBe("Success");
		expect((await rpc(admin, "SubscribeInstances", {}))._tag).toBe("Chunk");
		expect((await rpc(admin, "SubscribeDaemonSettings", {}))._tag).toBe(
			"Chunk",
		);
		expect(
			JSON.stringify(
				await rpc(admin, "SetPin", {
					_tag: "SetPin",
					pin: "6543",
					currentPin: "1234",
				}),
			),
		).toContain("wrong_pin");
		expect(
			JSON.stringify(
				await rpc(admin, "ManageEnvironment", {
					_tag: "ManageEnvironment",
					action: { kind: "list" },
				}),
			),
		).toContain("environment-forbidden");
		expect(
			JSON.stringify(
				await rpc(admin, "ListMcpTokens", { _tag: "ListMcpTokens" }),
			),
		).toContain("environment-forbidden");
		// A full legacy grant, or a restricted grant with the Admin flag, cannot delegate.
		const standard = { interactive: true, administrative: true };
		const delegate = (socket: WebSocket, action: object) =>
			rpc(socket, "ManageEnvironment", { _tag: "ManageEnvironment", action });
		const issueInvite = { kind: "invite", rights };
		for (const access of [
			standard,
			{ ...standard, manageAccess: true, files: false },
		]) {
			await manage({ kind: "change", grantId, rights: access });
			const client = await dial();
			expect(JSON.stringify(await delegate(client, issueInvite))).toContain(
				"environment-forbidden",
			);
		}
		await manage({
			kind: "change",
			grantId,
			rights: { ...standard, manageAccess: true },
		});
		const manager = await dial();
		for (const action of [
			{ kind: "reset" },
			{ kind: "change", grantId, rights },
			{ kind: "revoke", grantId },
		])
			expect((await delegate(manager, action)).exit._tag).toBe("Failure");
		const delegated = (await delegate(manager, issueInvite)).exit.value;
		expect(delegated.origin).toBe(own);
		const child = await http(
			exchange,
			{
				environmentId,
				invitation: delegated.invitation,
			},
			otherApp,
		);
		expect(child.status).toBe(200);
		const childId = JSON.parse(child.text).grantId;
		for (const action of [
			{ kind: "change", grantId: childId, rights: standard },
			{ kind: "revoke", grantId: childId },
		])
			expect((await delegate(manager, action)).exit._tag).toBe("Success");
		const unused = (await delegate(manager, issueInvite)).exit.value;
		const demoted = once(manager, "close");
		await manage({ kind: "change", grantId, rights });
		await demoted;
		expect(
			(
				await http(
					exchange,
					{ environmentId, invitation: unused.invitation },
					otherApp,
				)
			).status,
		).toBe(403);
		await expect(
			connect(origin, [protocol, oldViewer], undefined, viewer),
		).rejects.toThrow();
		const mapping = readFileSync(file, "utf8");
		for (const invalid of [
			{ ...JSON.parse(mapping), AllowFunnel: { [headers.host]: true } },
			{ Web: JSON.parse(mapping).Web },
			{ ...JSON.parse(mapping), Web: {} },
		]) {
			writeFileSync(file, JSON.stringify(invalid));
			expect((await issue()).status).toBe(403);
			writeFileSync(file, mapping);
		}
		const current = await dial();
		const revoked = once(current, "close");
		await manage({ kind: "revoke", grantId });
		await revoked;
		expect(await issue()).toMatchObject({ status: 403, allow: origin });
		expect(await http(descriptor)).toMatchObject({
			status: 403,
			allow: origin,
		});
		expect(
			(await http(descriptor, undefined, "https://unknown.example.ts.net"))
				.allow,
		).toBeUndefined();
		host.close();
		await daemon.stop();
		daemon = await start(port);
		expect((await issue()).status).toBe(403);
		const again = await connect(
			own,
			[],
			(await http("/auth", { pin: "4321" }, own)).cookie,
		);
		expect(
			(
				await rpc(again, "ManageEnvironment", {
					_tag: "ManageEnvironment",
					action: { kind: "list" },
				})
			).exit.value.environmentId,
		).toBe(environmentId);
		const fresh = await rpc(again, "ManageEnvironment", {
			_tag: "ManageEnvironment",
			action: { kind: "invite", origin, rights },
		});
		const newDevice = JSON.parse(
			(
				await http(exchange, {
					environmentId,
					invitation: fresh.exit.value.invitation,
				})
			).text,
		);
		const reissue = () =>
			http(tickets, {
				environmentId,
				credential: newDevice.credential,
				purpose: "rpc",
			});
		const live = await connect(origin, [
			protocol,
			JSON.parse((await reissue()).text).ticket,
		]);
		const pinClosed = once(live, "close");
		expect(
			(
				await rpc(again, "SetPin", {
					_tag: "SetPin",
					currentPin: "4321",
					pin: "6543",
				})
			).exit._tag,
		).toBe("Success");
		await pinClosed;
		expect((await reissue()).status).toBe(403);
		const signedIn = await connect(
			own,
			[],
			(await http("/auth", { pin: "6543" }, own)).cookie,
		);
		const reset = await rpc(signedIn, "ManageEnvironment", {
			_tag: "ManageEnvironment",
			action: { kind: "reset" },
		});
		expect(reset.exit._tag).toBe("Success");
		expect(reset.exit.value.environmentId).not.toBe(environmentId);
		expect(reset.exit.value.grants).toEqual([]);
		const db = new DatabaseSync(join(dir, "config", "events.db"));
		try {
			db.prepare(
				"INSERT INTO sessions (id,provider,title,created_at,updated_at,project_id,root_id) VALUES (?, 'claude', ?, ?, ?, ?, ?)",
			).run(
				"paired-root",
				"owned",
				Date.now(),
				Date.now(),
				slug,
				"paired-root",
			);
			const insert = db.prepare(
				"INSERT INTO attachment_blobs (hash,mime,size,bytes,created_at) VALUES (?,?,?,?,?)",
			);
			for (const [id, mime] of [
				["a", "text/html"],
				["b", "text/plain"],
			] as const)
				insert.run(id.repeat(64), mime, 4, Buffer.from("test"), Date.now());
		} finally {
			db.close();
		}
		await verifyShell({
			slug,
			origin,
			port,
			http,
			invite: async (interactive = false, administrative = false) => {
				const reply = await rpc(signedIn, "ManageEnvironment", {
					_tag: "ManageEnvironment",
					action: {
						kind: "invite",
						origin,
						rights: { interactive, administrative },
					},
				});
				const { invitation, environmentId } = reply.exit.value;
				return { origin: own, invitation, environmentId };
			},
		});
	} finally {
		for (const ws of sockets) ws.terminate();
		await daemon.stop();
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("enforces individual capabilities even when the old broad switches disagree", async () => {
	const { EnvironmentAccess } = await import(
		"../../../src/lib/server/environment-access.js"
	);
	const dir = mkdtempSync(join(tmpdir(), "conduit-rights-"));
	try {
		const store = new EnvironmentAccess(dir);
		const host = "https://b.example.ts.net";
		store.bind(host, "test");
		const grant = store.manage(
			{
				kind: "invite",
				origin,
				rights: {
					interactive: true,
					administrative: false,
					terminalRead: true,
					terminalWrite: false,
					files: true,
					sourceControl: false,
					previews: false,
					providers: true,
				},
			},
			host,
		);
		const device = store.request(
			origin,
			"/environment/exchange",
			"POST",
			grant,
		);
		if (!device || !("credential" in device)) throw Error("Missing device");
		const get = (purpose: string) =>
			store.request(origin, "/environment/ticket", "POST", {
				...device,
				purpose,
			});
		const token = get("rpc");
		if (!token || !("ticket" in token) || typeof token.ticket !== "string")
			throw Error("Missing ticket");
		const access = store.consume(origin, token.ticket, "rpc");
		expect(access?.register(() => {})).toBe(true);
		for (const name of [
			"SubscribePtys",
			"GetFileContent",
			"SessionDiffFile",
			"AddInstance",
			"input.submit",
		])
			expect(access?.allows(name), name).toBe(true);
		for (const name of [
			"CreatePty",
			"PtyInput",
			"ResizePty",
			"SessionDiffStage",
			"OpenBrowserTab",
			"SetPin",
			"Shutdown",
			"ManageEnvironment",
		])
			expect(access?.allows(name), name).toBe(false);
		expect(
			get("/browser-stream?tabId=tab-one&viewer=full&format=5"),
		).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
it("classifies every RPC, including streams, before project resolution", async () => {
	const { environmentPermissions } = await import(
		"../../../src/lib/server/environment-access.js"
	);
	expect(new Set(Object.keys(environmentPermissions))).toEqual(
		new Set(WsRpcGroup.requests.keys()),
	);
});
