// Codex opens its session's dev server in a Browser Tab and reads it: real Codex 0.172.0's
// recorded browser_open and browser_snapshot calls, in plan mode, answered over the runner bridge
// by conduit's real Browser Tabs in the pinned browser (6zn97.8). Failure cases: Codex is not
// offered the tools, or is offered them while Daemon Settings has them off; the open misses the
// session's server; the snapshot lacks the page's heading, the failed fetch, the console error or
// the refused request and its reason; the completed events carry no tab and Page Visit ids or the
// recorded ones; plan mode asks for approval; a call with the tools off runs.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import Database from "better-sqlite3";
import { Schema } from "effect";
import { afterEach, beforeAll, expect, it } from "vitest";
import type { AppServerTraceReport } from "../../../src/lib/provider/codex/app-server/trace-player.js";
import {
	codexModels,
	fixtureRows,
	rows,
	signedInCodexDiscoveryTrace,
	type TraceRow,
} from "../../helpers/codex-app-server.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const TIMEOUT = 90_000;
const RESULTS = "test-results/page-tools/codex-browser";
const recorded = fixtureRows("codex-browser-tabs");
const BROWSER_TOOLS = [
	"browser_open",
	"browser_status",
	"browser_list",
	"browser_snapshot",
	"browser_close",
];
const callIdOf = (tool: string) =>
	recorded.find(
		(row) =>
			row.message?.method === "item/tool/call" &&
			row.message.params?.["tool"] === tool,
	)?.message?.id;
const OPEN_CALL = callIdOf("browser_open");
const SNAPSHOT_CALL = callIdOf("browser_snapshot");
// The session's dev server: a heading, an image it does not serve, a console error and a script
// from a port no session owns.
const SERVER = `const page = '<!doctype html><title>Browser tabs fixture</title><h1>Browser tabs fixture</h1><img src="/missing.png"><script>console.error("fixture console error")</script><script src="http://localhost:' + process.env.REFUSED_PORT + '/refused.js"></script>';
const server = require("node:http").createServer((req, res) => {
	if (req.url !== "/") { res.statusCode = 404; return res.end(); }
	res.setHeader("content-type", "text/html");
	res.end(page);
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ pid: process.pid, port: server.address().port })));`;

let executable = "";
let harness: ProcessHarness | undefined;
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
});

// A node server whose environment carries `env`'s markers as an agent's shell does, or none. Orphaned
// through a shell that exits, so its ancestry carries no marker of the session this test may
// itself run inside.
const listen = async (env: NodeJS.ProcessEnv) => {
	const clean: NodeJS.ProcessEnv = { ...process.env, SERVER };
	for (const marker of [
		"CONDUIT_SESSION_ID",
		"CODEX_THREAD_ID",
		"CONDUIT_OPENCODE_SESSION_ID",
	])
		delete clean[marker];
	const shell = spawn(
		"/bin/sh",
		["-c", `"${process.execPath}" -e "$SERVER" &`],
		{
			env: { ...clean, ...env },
			detached: true,
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	const { value } = await createInterface({
		input: shell.stdout ?? process.stdin,
	})
		[Symbol.asyncIterator]()
		.next();
	const server: { pid: number; port: number } = JSON.parse(String(value));
	servers.push(server.pid);
	return server;
};

// A daemon replaying signed-in Codex with Browser tools `on`, and a plan-mode Codex session.
const start = async (name: string, on: boolean) => {
	const root = resolve(RESULTS, name);
	mkdirSync(root, { recursive: true });
	const reportPath = join(root, "trace-report.jsonl");
	const capturePath = join(root, "capture.jsonl");
	writeFileSync(reportPath, "");
	writeFileSync(capturePath, "");
	harness = ProcessHarness.create({
		dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
	});
	const fixture = harness;
	const configPath = join(fixture.configDir, "daemon.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			...JSON.parse(readFileSync(configPath, "utf8")),
			pageBrowserPath: executable,
			browserTools: on,
		}),
	);
	const tracePath = join(fixture.root, "codex-replay.jsonl");
	writeFileSync(
		tracePath,
		`${signedInCodexDiscoveryTrace()
			.map((row) => JSON.stringify(row))
			.join("\n")}\n`,
	);
	await fixture.restart({
		startupTimeoutMs: TIMEOUT,
		runnerStartupTimeoutMs: TIMEOUT,
		serviceEnvironment: {
			CONDUIT_PORT_WATCH_INTERVAL_MS: "200",
			CONDUIT_PORT_WATCH_HOLD_MS: "0",
			CONDUIT_CODEX_APP_SERVER_TRACE: tracePath,
			CONDUIT_CODEX_APP_SERVER_CAPTURE: capturePath,
			CONDUIT_CODEX_APP_SERVER_TRACE_REPORT: reportPath,
		},
	});
	const browser = await fixture.connect();
	await browser.followSessions();
	browser.followInstances();
	const codex = (frame: Record<string, unknown>) =>
		frame["type"] === "instances" && Array.isArray(frame["instances"])
			? (frame["instances"] as readonly { id: string; driver: string }[]).find(
					({ driver }) => driver === "codex",
				)
			: undefined;
	const account = codex(await browser.waitFor((frame) => !!codex(frame)));
	if (!account) throw new Error("No Codex account");
	await codexModels(browser, account.id);
	const sessionId = await browser.createSession(
		"Browser",
		account.id,
		"codex",
		{
			modelId: "gpt-6.1-sol",
			contextWindow: "",
			permissionMode: "plan",
		},
	);
	const captured = () => rows<TraceRow>(capturePath);
	return {
		fixture,
		browser,
		sessionId,
		root,
		reportPath,
		/** Replays the recording, its port 4173 now `port`, and waits for the turn. */
		send: async (port: number) => {
			writeFileSync(
				tracePath,
				`${recorded
					.map((row) =>
						JSON.stringify(row)
							.replaceAll('"port":4173', `"port":${port}`)
							.replaceAll("localhost:4173", `localhost:${port}`),
					)
					.join("\n")}\n`,
			);
			await browser.send(sessionId, "Open my dev server and read it", TIMEOUT);
		},
		/** Conduit's answer to the call with this request id, as Codex received it. */
		reply: (id: string | number | undefined) =>
			decodeReply(
				captured().find(
					(row) =>
						row.dir === "out" &&
						row.message?.method === undefined &&
						row.message?.id === id,
				)?.message?.result,
			),
		threadStartTools: () =>
			(
				(captured().find(
					(row) => row.dir === "out" && row.message?.method === "thread/start",
				)?.message?.params?.["dynamicTools"] ?? []) as readonly {
					name: string;
				}[]
			).map(({ name }) => name),
	};
};

const decodeReply = Schema.decodeUnknownSync(
	Schema.Struct({
		success: Schema.Boolean,
		contentItems: Schema.Array(Schema.Struct({ text: Schema.String })),
	}),
);

/** The session's browser tool events and any approval it asked for, kept as an artifact. */
const stored = (fixture: ProcessHarness, sessionId: string, root: string) => {
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		const events = db
			.prepare<[string], { type: string; data: string }>(
				"SELECT type, data FROM events WHERE session_id = ? AND type IN ('tool.started', 'tool.completed', 'permission.asked') ORDER BY sequence",
			)
			.all(sessionId)
			.map((event) => ({
				type: event.type,
				data: JSON.parse(event.data) as Record<string, unknown>,
			}));
		writeFileSync(
			join(root, "events.json"),
			`${JSON.stringify(events, null, 2)}\n`,
		);
		return events;
	} finally {
		db.close();
	}
};

const finish = async (fixture: ProcessHarness, reportPath: string) => {
	await fixture.dispose();
	harness = undefined;
	const reports = rows<AppServerTraceReport>(reportPath);
	expect(reports.length).toBeGreaterThan(0);
	for (const report of reports) {
		expect(report.consumed).toBe(report.total);
		expect(report.mismatches).toEqual([]);
	}
};

it("Codex in plan mode opens its session's server and reads its heading, failed fetch, console error and refusal, with no approval", async () => {
	const {
		fixture,
		browser,
		sessionId,
		root,
		reportPath,
		send,
		reply,
		threadStartTools,
	} = await start("reads", true);
	// An unmarked server: listening, but no session's.
	const other = await listen({});
	const own = await listen({
		CONDUIT_SESSION_ID: sessionId,
		REFUSED_PORT: String(other.port),
	});
	await browser.waitFor(
		(frame) =>
			frame["type"] === "session_row" &&
			frame["id"] === sessionId &&
			((frame["servers"] ?? []) as readonly { port: number }[]).some(
				({ port }) => port === own.port,
			),
	);
	await send(own.port);

	expect(threadStartTools()).toEqual(expect.arrayContaining(BROWSER_TOOLS));
	const opened = reply(OPEN_CALL);
	const tab = JSON.parse(opened.contentItems[0]?.text ?? "{}");
	expect(opened.success).toBe(true);
	expect(tab).toMatchObject({
		tabId: expect.stringMatching(/^tab-/),
		visitId: expect.stringMatching(/^visit-/),
		url: expect.stringContaining(`:${own.port}`),
		driver: "agent",
	});
	const snapshot = reply(SNAPSHOT_CALL);
	const text = snapshot.contentItems[0]?.text ?? "";
	writeFileSync(join(root, "snapshot.json"), `${text}\n`);
	expect(snapshot.success).toBe(true);
	const read = JSON.parse(text);
	expect(read).toMatchObject({ tabId: tab.tabId, visitId: tab.visitId });
	expect(read.snapshot).toContain('heading "Browser tabs fixture"');
	expect(read.consoleErrors).toContain("fixture console error");
	expect(read.failedRequests).toContainEqual({
		url: `http://localhost:${own.port}/missing.png`,
		failure: "HTTP 404",
	});
	expect(read.refusedRequests).toContainEqual(
		expect.objectContaining({
			port: other.port,
			reason: "not-session-server",
		}),
	);

	const events = stored(fixture, sessionId, root);
	expect(events.filter(({ type }) => type === "permission.asked")).toEqual([]);
	const browserTab = {
		_tag: "browserTab",
		tabId: tab.tabId,
		visitId: tab.visitId,
	};
	const completed = events.filter(({ type }) => type === "tool.completed");
	expect(completed.map(({ data }) => data["refs"])).toEqual([
		browserTab,
		browserTab,
	]);
	await finish(fixture, reportPath);
});

it("with Browser tools off in Daemon Settings, Codex is not offered them and its calls do not run", async () => {
	const {
		fixture,
		sessionId,
		root,
		reportPath,
		send,
		reply,
		threadStartTools,
	} = await start("off", false);
	await send(4173);

	expect(
		threadStartTools().filter((name) => name.startsWith("browser_")),
	).toEqual([]);
	for (const id of [OPEN_CALL, SNAPSHOT_CALL])
		expect(reply(id)).toEqual({
			success: false,
			contentItems: [
				expect.objectContaining({
					text: "Browser tools are turned off in conduit's Daemon Settings, so the call did not run.",
				}),
			],
		});
	stored(fixture, sessionId, root);
	await finish(fixture, reportPath);
});
