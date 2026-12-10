// OpenCode opens its session's dev server in a Browser Tab, evaluates in it and snapshots it: the
// pinned real OpenCode runs conduit's managed plugin against a scripted loopback model in plan
// mode, and conduit's real Browser Tabs answer each call over the protected socket (6zn97.20).
// Failure cases: the model is not offered the tools, or is offered them with Browser tools off; a
// tool row loses its canonical name, tab id or Page Visit id; browser_evaluate runs before the
// user allows it, or asks through OpenCode instead of conduit; an unprompted tool asks; a call
// from an unmanaged instance or for an OpenCode session no conduit session holds runs.
//
// UPDATE_OPENCODE_BROWSER_RECORDING=1 also writes the wire this run saw to
// test/e2e/fixtures/recorded/opencode-browser-tools.opencode.json.gz, which
// test/integration/flows/opencode-browser-tools-replay.integration.ts replays. Review it first.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import {
	type ChatRequest,
	recordTurn,
	serveLoopbackModel,
	tapOpenCode,
	toolCall,
} from "../../helpers/opencode-loopback.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { resolveRealOpenCode } from "../../helpers/real-opencode.js";

const TIMEOUT = 90_000;
const RESULTS = resolve("test-results/page-tools/opencode-browser");
const RECORDING = resolve(
	"test/e2e/fixtures/recorded/opencode-browser-tools.opencode.json.gz",
);
const INSTANCE = "managed-test";
const PROMPT = "Open my dev server and read its title.";
const TITLE = "Browser tools fixture";
const SERVER = `const server = require("node:http").createServer((req, res) => {
	res.setHeader("content-type", "text/html");
	res.end('<!doctype html><title>${TITLE}</title><h1>${TITLE}</h1>');
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ pid: process.pid, port: server.address().port })));`;

let executable = "";
let harness: ProcessHarness | undefined;
let model: Server | undefined;
const servers: number[] = [];

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	executable = await installPageBrowser();
}, PAGE_BROWSER_INSTALL_TIMEOUT_MS);

afterEach(async () => {
	for (const pid of servers.splice(0)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
	await harness?.dispose();
	harness = undefined;
	model?.closeAllConnections();
	model?.close();
	model = undefined;
});

// The session's dev server, its environment marked as the agent's shell marks it. Orphaned through
// a shell that exits, so its ancestry carries no marker of the session this test may run inside.
const listen = async (sessionId: string) => {
	const env: NodeJS.ProcessEnv = { ...process.env, SERVER };
	for (const marker of [
		"CONDUIT_SESSION_ID",
		"CODEX_THREAD_ID",
		"CONDUIT_OPENCODE_SESSION_ID",
	])
		delete env[marker];
	const shell = spawn(
		"/bin/sh",
		["-c", `"${process.execPath}" -e "$SERVER" &`],
		{
			env: { ...env, CONDUIT_SESSION_ID: sessionId },
			detached: true,
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	const { value } = await createInterface({
		input: shell.stdout ?? process.stdin,
	})
		[Symbol.asyncIterator]()
		.next();
	const listening: { pid: number; port: number } = JSON.parse(String(value));
	servers.push(listening.pid);
	return listening.port;
};

/**
 * A real managed OpenCode whose model is `reply`, under Daemon Settings' Browser tools `on`, and
 * a plan-mode session on it.
 */
const start = async (
	on: boolean,
	requests: ChatRequest[],
	reply: (request: ChatRequest) => object,
) => {
	const served = await serveLoopbackModel(requests, TITLE, reply);
	model = served.model;
	const fixture = ProcessHarness.create({
		managedOpenCode: true,
		realOpenCode: resolveRealOpenCode(),
	});
	harness = fixture;
	const configPath = join(fixture.configDir, "daemon.json");
	const seed = JSON.parse(readFileSync(configPath, "utf8")) as {
		instances: { env: Record<string, string> }[];
	};
	writeFileSync(
		configPath,
		JSON.stringify({
			...seed,
			pageBrowserPath: executable,
			browserTools: on,
			instances: seed.instances.map((instance) => ({
				...instance,
				env: {
					...instance.env,
					OPENCODE_CONFIG_CONTENT: JSON.stringify(served.config),
				},
			})),
		}),
	);
	await fixture.restart({
		startupTimeoutMs: TIMEOUT,
		serviceEnvironment: {
			CONDUIT_PORT_WATCH_INTERVAL_MS: "200",
			CONDUIT_PORT_WATCH_HOLD_MS: "0",
		},
	});
	const browser = await fixture.connect();
	await browser.followSessions();
	// test-waits-allow polling: the real server takes a while to listen.
	await vi.waitFor(() => browser.startInstance(INSTANCE), {
		timeout: 60_000,
		interval: 500,
	});
	const sessionId = await browser.createSession(TITLE, INSTANCE, "opencode", {
		modelProviderId: "pages",
		modelId: "main",
		permissionMode: "plan",
	});
	return { fixture, browser, sessionId };
};

const offered = (request: ChatRequest | undefined) =>
	request?.tools?.map((tool) => tool.function.name) ?? [];

const systemPrompt = (request: ChatRequest | undefined) =>
	JSON.stringify(
		request?.messages.filter(({ role }) => role === "system") ?? [],
	);
const BROWSER_PROMPT = "open it in a browser tab with browser_open";

// test-waits-allow timeout-override: a real OpenCode starts, fetching its model provider package on a cold cache, then the browser loads the page.
it("a real OpenCode agent in plan mode opens, evaluates and snapshots its dev server, asking conduit only before the evaluate", async () => {
	mkdirSync(RESULTS, { recursive: true });
	const requests: ChatRequest[] = [];
	let port = 0;
	// browser_open, browser_evaluate on the tab it opened, browser_snapshot, then an answer.
	const { fixture, browser, sessionId } = await start(
		true,
		requests,
		(input) => {
			const answered = input.messages.filter(
				({ role }) => role === "tool",
			).length;
			const tabId = [
				...JSON.stringify(input.messages).matchAll(
					/tabId\\?":\\?"(tab-[^"\\]+)/g,
				),
			].at(-1)?.[1];
			return answered === 0
				? toolCall("browser_open", { port })
				: answered === 1 && tabId
					? toolCall("browser_evaluate", {
							tabId,
							expression: "document.title",
						})
					: answered === 2 && tabId
						? toolCall("browser_snapshot", { tabId })
						: { role: "assistant", content: "Read it." };
		},
	);
	port = await listen(sessionId);
	await browser.waitFor(
		(frame) =>
			frame["type"] === "session_row" &&
			frame["id"] === sessionId &&
			((frame["servers"] ?? []) as readonly { port: number }[]).some(
				(server) => server.port === port,
			),
	);
	const instance = (
		JSON.parse(
			readFileSync(join(fixture.configDir, "daemon.json"), "utf8"),
		) as {
			instances: { id: string; port: number; env: Record<string, string> }[];
		}
	).instances.find(({ id }) => id === INSTANCE);
	if (!instance?.port) throw new Error("Managed OpenCode did not start");
	const tap = await tapOpenCode(
		instance.port,
		`Basic ${Buffer.from(`${instance.env["OPENCODE_SERVER_USERNAME"]}:${instance.env["OPENCODE_SERVER_PASSWORD"]}`).toString("base64")}`,
		fixture.projectDir,
	);
	const turn = browser.send(sessionId, PROMPT, TIMEOUT);

	// Conduit asks before the evaluate, and the model sees no result of it until the user allows.
	const ask = await browser.waitFor(
		(frame) =>
			frame["type"] === "permission_pending" &&
			frame["sessionId"] === sessionId,
	);
	expect(ask["toolName"]).toBe("browser_evaluate");
	expect(
		requests.filter(
			(request) =>
				request.model === "main" &&
				request.messages.filter(({ role }) => role === "tool").length > 1,
		),
	).toEqual([]);
	await browser.answerApproval(ask, "allow");
	await turn;
	await tap.stop();

	const main = requests.filter((request) => request.model === "main");
	expect(main).toHaveLength(4);
	expect(systemPrompt(main[0])).toContain(BROWSER_PROMPT);
	for (const request of main)
		expect(offered(request)).toEqual(
			expect.arrayContaining([
				"browser_open",
				"browser_evaluate",
				"browser_snapshot",
				"browser_act",
				"browser_dialog",
			]),
		);

	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		const events = db
			.prepare<[string], { type: string; data: string; provider: string }>(
				"SELECT type, data, provider FROM events WHERE session_id = ? AND type IN ('tool.started', 'tool.completed', 'permission.asked', 'permission.resolved') ORDER BY sequence",
			)
			.all(sessionId)
			.map((event) => ({
				type: event.type,
				provider: event.provider,
				data: JSON.parse(event.data) as Record<string, unknown>,
			}));
		writeFileSync(
			join(RESULTS, "events.json"),
			`${JSON.stringify(events, null, 2)}\n`,
		);
		const of = (type: string) => events.filter((event) => event.type === type);
		expect(of("tool.started").map(({ data }) => data["toolName"])).toEqual([
			"browser_open",
			"browser_evaluate",
			"browser_snapshot",
		]);
		// One ask, conduit's own, for the evaluate alone, allowed once.
		expect(
			of("permission.asked").map(({ provider, data }) => [
				provider,
				data["toolName"],
			]),
		).toEqual([["conduit", "browser_evaluate"]]);
		expect(of("permission.resolved")).toHaveLength(1);
		// Every completed row names the tab and the Page Visit its output reports.
		const completed = of("tool.completed");
		expect(completed).toHaveLength(3);
		const opened = JSON.parse(String(completed[0]?.data["result"])) as {
			tabId: string;
			visitId: string;
		};
		expect(opened).toMatchObject({
			tabId: expect.stringMatching(/^tab-/),
			visitId: expect.stringMatching(/^visit-/),
		});
		for (const { data } of completed)
			expect(data["refs"]).toEqual({
				_tag: "browserTab",
				tabId: opened.tabId,
				visitId: opened.visitId,
			});
		expect(JSON.parse(String(completed[1]?.data["result"]))).toMatchObject({
			value: TITLE,
		});

		// The wire, as OpenCode served it, for the replay.
		const providerSessionId = db
			.prepare<[string], { provider_sid: string }>(
				"SELECT provider_sid FROM sessions WHERE id = ?",
			)
			.get(sessionId)?.provider_sid;
		const session = (await tap.read(`/session/${providerSessionId}`)) as {
			id: string;
		};
		const { text } = await recordTurn({
			name: "opencode-browser-tools",
			tap,
			root: fixture.root,
			directory: fixture.projectDir,
			session,
			title: TITLE,
			prompt: PROMPT,
			messages: await tap.read(`/session/${session.id}/message`),
		});
		writeFileSync(join(RESULTS, "wire.opencode.json.gz"), gzipSync(text));
		if (process.env["UPDATE_OPENCODE_BROWSER_RECORDING"] === "1")
			writeFileSync(RECORDING, gzipSync(text));
		writeFileSync(
			join(RESULTS, "model-requests.json"),
			`${JSON.stringify(
				requests.map((request) => ({
					model: request.model,
					tools: offered(request),
					roles: request.messages.map(({ role }) => role),
				})),
				null,
				2,
			)}\n`,
		);
	} finally {
		db.close();
	}
}, 240_000);

// test-waits-allow timeout-override: a real OpenCode starts, fetching its model provider package on a cold cache.
it("a real OpenCode started with Browser tools off offers its model none of them", async () => {
	mkdirSync(RESULTS, { recursive: true });
	const requests: ChatRequest[] = [];
	const { browser, sessionId } = await start(false, requests, () => ({
		role: "assistant",
		content: "Nothing to open.",
	}));
	await browser.send(sessionId, PROMPT, TIMEOUT);
	const main = requests.filter((request) => request.model === "main");
	writeFileSync(
		join(RESULTS, "off-model-tools.json"),
		`${JSON.stringify(main.map(offered), null, 2)}\n`,
	);
	expect(main).toHaveLength(1);
	expect(offered(main[0])).toEqual(
		expect.arrayContaining(["html_preview", "html_render"]),
	);
	expect(
		offered(main[0]).filter((name) => name.startsWith("browser_")),
	).toEqual([]);
	expect(systemPrompt(main[0])).not.toContain("browser_");
}, 240_000);

// test-waits-allow timeout-override: managed OpenCode starts before the calls.
it(
	"refuses a Browser Tool call from an unmanaged instance or for an OpenCode session no conduit session holds",
	async () => {
		const fixture = ProcessHarness.create({ managedOpenCode: true });
		harness = fixture;
		await fixture.restart();
		const socket = join(fixture.configDir, "relay.sock");
		const browser = await fixture.connect();
		const sessionId = await browser.createSession(
			"Refusals",
			INSTANCE,
			"opencode",
		);
		const call = (instanceId: string, providerSessionId: string) =>
			sendRpcRequest(socket, {
				_tag: "OpenCodePageTool",
				instanceId,
				providerSessionId,
				toolName: "browser_list",
				arguments: {},
			});
		await expect(call("opencode", sessionId)).rejects.toMatchObject({
			_tag: "WsRpcError",
			message: expect.stringContaining("require a Conduit-managed"),
		});
		await expect(call(INSTANCE, "ses_unbound")).rejects.toMatchObject({
			_tag: "WsRpcError",
			message: expect.stringContaining("No Conduit session is bound"),
		});
		// The bound session's own call runs.
		await expect(call(INSTANCE, sessionId)).resolves.toMatchObject({
			ok: true,
		});
	},
	TIMEOUT,
);
