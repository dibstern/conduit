import { once } from "node:events";
import { renameSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { createServer } from "node:https";
import { connect, type Socket } from "node:net";
import { backup, DatabaseSync } from "node:sqlite";
import {
	expect,
	type Page,
	type TestInfo,
	test,
	webkit,
} from "@playwright/test";
import { Effect } from "effect";
import { hashPin } from "../../../src/lib/auth.js";
import { DaemonSettings } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import { makeTestTlsCerts } from "../../helpers/tls-cert-fixture.js";
import {
	createReplayHarness,
	type ReplayHarness,
} from "../helpers/e2e-harness.js";

const dns = "test.tailnet.ts.net";
const pin = "4321";
export const environmentOptions = {
	ignoreHTTPSErrors: true,
	launchOptions: { args: [`--host-resolver-rules=MAP ${dns} [::1]`] },
};

function tailnet(info: TestInfo) {
	const bin = info.outputPath("tailscale.cjs");
	writeFileSync(
		bin,
		`#!/usr/bin/env node
const fs=require("node:fs"), file=__dirname+"/serve.json";
if(process.argv[2]==="status") console.log(JSON.stringify({BackendState:"Running",Self:{DNSName:"${dns}."},CertDomains:["${dns}"]}));
else {
const obj=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{TCP:{},Web:{}};
if(process.argv[3]==="status") console.log(JSON.stringify(obj));
else if(process.argv[3]==="--bg"){
 const proxy=process.argv.at(-1), port=new URL(proxy).port;
 obj.TCP[port]={HTTPS:true};obj.Web["${dns}:"+port]={Handlers:{"/":{Proxy:proxy}}};
 fs.writeFileSync(file,JSON.stringify(obj));
}}`,
		{ mode: 0o755 },
	);
	process.env["CONDUIT_TAILSCALE_BIN"] = bin;
	const { key, cert } = makeTestTlsCerts();
	return { key, cert };
}

async function serve(harness: ReplayHarness, tls: ReturnType<typeof tailnet>) {
	const port = harness.appPort;
	await harness.project.daemon.runPromise(
		Effect.flatMap(DaemonSettings, (settings) =>
			settings.update((current) => ({
				...current,
				pinHash: hashPin(pin),
				tailscaleServeEnabled: true,
			})),
		),
	);
	const sockets = new Set<Socket>();
	const paired = new Set<Socket>();
	const server = createServer(tls, (req, res) => {
		// Serve the test entry over TLS so the browser knows the origin's address space.
		if (req.url === "/proof") {
			res.writeHead(200, { "content-type": "text/html" });
			res.end("<!doctype html><body></body>");
			return;
		}
		const proxy = request(
			{
				host: "127.0.0.1",
				port,
				method: req.method,
				path: req.url,
				headers: { ...req.headers, "x-forwarded-proto": "https" },
			},
			(response) => {
				res.writeHead(response.statusCode ?? 502, response.headers);
				response.pipe(res);
			},
		);
		proxy.on("error", () => res.destroy());
		req.pipe(proxy);
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	server.on("upgrade", (req, socket, head) => {
		const proxy = connect(port, "127.0.0.1");
		if (req.headers.origin !== `https://${dns}:${port}`) {
			paired.add(proxy);
			proxy.on("close", () => paired.delete(proxy));
		}
		proxy.on("error", () => socket.destroy());
		socket.on("error", () => proxy.destroy());
		socket.on("close", () => proxy.destroy());
		proxy.on("close", () => socket.destroy());
		proxy.write(`GET ${req.url} HTTP/1.1\r\n`);
		for (let i = 0; i < req.rawHeaders.length; i += 2)
			proxy.write(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`);
		proxy.write("X-Forwarded-Proto: https\r\n\r\n");
		proxy.write(head);
		socket.pipe(proxy).pipe(socket);
	});
	server.listen(port, "::1");
	await once(server, "listening");
	function disconnect() {
		for (const s of paired) s.destroy();
	}
	return {
		origin: `https://${dns}:${port}`,
		disconnect,
		stop() {
			server.close();
			for (const s of sockets) s.destroy();
			disconnect();
		},
	};
}
export async function signIn(page: Page, code = pin) {
	const input = page.getByPlaceholder("PIN (4-8 digits)");
	await input.fill(code);
	if (code.length < 8) await input.press("Enter");
	await expect(input).toBeHidden();
}
export async function targetedInvite(host: Page, app: string) {
	await host.getByRole("checkbox", { name: "Restrict to one app" }).check();
	await expect(host.getByLabel("App origin")).toBeVisible();
	await host.getByLabel("App origin").fill(app);
	return createInvitation(host, app);
}

export async function createInvitation(host: Page, app: string) {
	await host.getByRole("button", { name: "Create invitation" }).click();
	const link = host.getByLabel("Invitation link");
	await expect(link).toHaveValue(/^https:.*#.*invitation=/);
	const url = new URL(await link.inputValue());
	if (url.origin !== app || url.search)
		throw new Error("Unexpected pairing destination");
	return url.href;
}
export async function settings(page: Page) {
	await page.getByRole("button", { name: "More actions", exact: true }).click();
	await page.getByTestId("overflow-settings").click();
	await page.getByTestId("settings-tab-server").click();
}

// WebKit has no Chromium-style resolver rules. Limit CONNECT to these
// two exact test origins, as in the mobile preview gate fixture.
async function webkitPage(
	local: string,
	remote: string,
	dispose: Array<() => Promise<void> | void>,
) {
	const route = createHttpServer((_, res) => res.writeHead(405).end());
	const destinations = [new URL(local), new URL(remote)];
	route.on("connect", (req, socket, head) => {
		const to = destinations.find((url) => url.host === req.url);
		if (!to) {
			socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		const upstream = connect(Number(to.port), "::1", () => {
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			upstream.write(head);
			upstream.pipe(socket).pipe(upstream);
		});
		upstream.on("error", () => socket.destroy());
		socket.on("error", () => upstream.destroy());
		socket.on("close", () => upstream.destroy());
	});
	route.listen(0, "127.0.0.1");
	dispose.push(() => {
		route.close();
	});
	await once(route, "listening");
	const addr = route.address();
	if (!addr || typeof addr === "string") throw new Error("No test proxy");
	const browser = await webkit.launch({
		proxy: { server: `http://127.0.0.1:${addr.port}` },
	});
	dispose.push(() => browser.close());
	return browser.newPage({ ignoreHTTPSErrors: true });
}
type TestMachine = Awaited<ReturnType<typeof serve>>;
type TwoHosts = {
	a: ReplayHarness;
	b: ReplayHarness;
	local: TestMachine;
	remote: TestMachine;
	host: Page;
	invite: () => Promise<string>;
	/** Another machine whose sessions have the same ids as the first two. */
	third: () => Promise<{ harness: ReplayHarness; machine: TestMachine }>;
	webkitPage: () => Promise<Page>;
};
export const environmentTest = test.extend<{
	hosts: TwoHosts;
	projectFolders: boolean;
	workspaceJourney: boolean;
}>({
	projectFolders: [false, { option: true }],
	workspaceJourney: [false, { option: true }],
	hosts: async (
		{ browser, isMobile, projectFolders, workspaceJourney },
		use,
		info,
	) => {
		test.skip(
			isMobile && !workspaceJourney,
			"The desktop run exercises the transport with both machines.",
		);
		const previous = process.env["CONDUIT_TAILSCALE_BIN"];
		const tls = tailnet(info);
		const disposers: Array<() => Promise<void> | void> = [];
		try {
			const harness = (name: string) =>
				createReplayHarness(
					workspaceJourney && !isMobile ? "advanced-diff" : "chat-simple",
					projectFolders
						? { projectDir: info.outputPath(name, "project") }
						: {},
				);
			const a = await harness("A");
			disposers.push(() => a.stop());
			const host = await browser.newPage({
				ignoreHTTPSErrors: true,
				viewport: { width: 1440, height: 900 },
				isMobile: false,
				hasTouch: false,
			});
			disposers.push(() => host.close());

			const twin = async (name: string) => {
				const copy = await harness(name);
				disposers.push(() => copy.stop());
				const source = new DatabaseSync(a.eventsDbPath, { readOnly: true });
				try {
					await backup(source, `${copy.eventsDbPath}.seed`);
				} finally {
					source.close();
				}
				await copy.restart(() =>
					renameSync(`${copy.eventsDbPath}.seed`, copy.eventsDbPath),
				);
				const machine = await serve(copy, tls);
				disposers.push(machine.stop);
				return { harness: copy, machine };
			};
			const local = await serve(a, tls);
			disposers.push(local.stop);
			const { harness: b, machine: remote } = await twin("B");
			const invite = () => targetedInvite(host, local.origin);

			await use({
				a,
				b,
				local,
				remote,
				host,
				invite,
				third: () => twin("C"),
				webkitPage: () => webkitPage(local.origin, remote.origin, disposers),
			});
		} finally {
			if (previous === undefined) delete process.env["CONDUIT_TAILSCALE_BIN"];
			else process.env["CONDUIT_TAILSCALE_BIN"] = previous;
			await Promise.all(disposers.reverse().map(async (dispose) => dispose()));
		}
	},
});
