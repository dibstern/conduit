// Codex opens its session's dev server in a Browser Tab and reads it: real Codex 0.172.0's
// recorded browser_open and browser_snapshot calls, in plan mode, answered over the runner bridge
// by conduit's real Browser Tabs in the pinned browser (6zn97.8). Failure cases: Codex is not
// offered the tools, or is offered them while Daemon Settings has them off; the open misses the
// session's server; the snapshot lacks the page's heading, the failed fetch, the console error or
// the refused request and its reason; the completed events carry no tab and Page Visit ids or the
// recorded ones; plan mode asks for approval; a call with the tools off runs.
//
// Codex then acts in the tab (6zn97.12): it fills and submits a form, waits for the result and
// reads it back. Failure cases: the form does not submit or the evaluate misses the result; an
// evaluate over 64 KiB returns; a ref from before a navigate still clicks; act, navigate or
// evaluate runs while the user drives, or wait_for refuses; act or evaluate runs without
// conduit's approval, or navigate or wait_for asks; an act publishes no agent pointer; Stop
// leaves the wait running, or closes the tab.
//
// Then Codex's recorded dialog calls (6zn97.13). Failure cases: plan mode answers a page's confirm or sign-in
// without asking, or asks before resize or appearance; a sign-in is accepted; after the user picks
// follow and Codex sets dark, the page is not dark at 500x700.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import Database from "better-sqlite3";
import { Effect, Option, Schema, Stream } from "effect";
import { afterEach, beforeAll, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
	BROWSER_STREAM_FORMAT,
	BROWSER_STREAM_PATH,
	type BrowserTabEntry,
} from "../../../src/lib/contracts/browser.js";
import type { AppServerTraceReport } from "../../../src/lib/provider/codex/app-server/trace-player.js";
import type { HistoryMessagePart } from "../../../src/lib/shared-types.js";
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
const acts = fixtureRows("codex-browser-acts");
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
const dialogsRecorded = fixtureRows("codex-browser-dialogs");
/** browser_open, dialog, set_appearance, resize, snapshot, open the sign-in, accept it, dismiss it. */
const DIALOG_CALLS = dialogsRecorded
	.filter((row) => row.message?.method === "item/tool/call")
	.map((row) => row.message?.id);
// The session's dev server: a heading, an image it does not serve, a console error and a script
// from a port no session owns.
const SERVER = `const page = '<!doctype html><title>Browser tabs fixture</title><h1>Browser tabs fixture</h1><img src="/missing.png"><script>console.error("fixture console error")</script><script src="http://localhost:' + process.env.REFUSED_PORT + '/refused.js"></script>';
const server = require("node:http").createServer((req, res) => {
	if (req.url !== "/") { res.statusCode = 404; return res.end(); }
	res.setHeader("content-type", "text/html");
	res.end(page);
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ pid: process.pid, port: server.address().port })));`;
// A guestbook: a form that posts a name to /signed, which thanks it, and a link.
const GUESTBOOK = `const form = '<!doctype html><title>Guestbook</title><h1>Guestbook</h1><form method="post" action="/signed"><label>Name <input name="name"></label> <button>Sign</button></form><p><a href="/about">About</a></p>';
const server = require("node:http").createServer((req, res) => {
	res.setHeader("content-type", "text/html");
	if (req.url === "/signed") {
		let body = "";
		req.on("data", (chunk) => { body += chunk; });
		return req.on("end", () => res.end('<!doctype html><title>Signed</title><output>Thanks, ' + new URLSearchParams(body).get("name") + '</output>'));
	}
	res.end(req.url === "/about" ? '<!doctype html><title>About</title><p>About</p>' : form);
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ pid: process.pid, port: server.address().port })));`;

// A page that asks on load and shows the answer, and in CSS its colour scheme and size; and a sign-in.
const DIALOGS_SERVER = `const server = require("node:http").createServer((req, res) => {
	if (req.url === "/private") {
		res.writeHead(401, { "www-authenticate": 'Basic realm="fixture"' });
		return res.end();
	}
	res.setHeader("content-type", "text/html");
	res.end(process.env.PAGE);
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ pid: process.pid, port: server.address().port })));`;
const DIALOGS_PAGE = `<!doctype html><title>Dialogs fixture</title><style>
.dark, .sized { display: none }
@media (prefers-color-scheme: dark) { .dark { display: block } .light { display: none } }
@media (width: 500px) and (height: 700px) { .sized { display: block } .unsized { display: none } }
</style>
<p id="answer"></p><p class="dark">dark page</p><p class="light">light page</p>
<p class="sized">sized 500x700</p><p class="unsized">other size</p>
<script>document.getElementById("answer").textContent = "confirmed " + confirm("Save your changes?");</script>`;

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
const listen = async (env: NodeJS.ProcessEnv, server = SERVER) => {
	const clean: NodeJS.ProcessEnv = { ...process.env, SERVER: server };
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
	const listening: { pid: number; port: number } = JSON.parse(String(value));
	servers.push(listening.pid);
	return listening;
};

// A daemon replaying signed-in Codex with Browser tools `on`, and a plan-mode Codex session.
const start = async (name: string, on: boolean, trace = recorded) => {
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
		/** Resolves once the session's row lists `port` as its server. */
		served: (port: number) =>
			browser.waitFor(
				(frame) =>
					frame["type"] === "session_row" &&
					frame["id"] === sessionId &&
					((frame["servers"] ?? []) as readonly { port: number }[]).some(
						(server) => server.port === port,
					),
			),
		/** Replays the recording, its port 4173 now `port`, and waits for the turn. */
		send: (port: number) => {
			writeFileSync(
				tracePath,
				`${trace
					.map((row) =>
						JSON.stringify(row)
							.replaceAll('"port":4173', `"port":${port}`)
							.replaceAll("localhost:4173", `localhost:${port}`),
					)
					.join("\n")}\n`,
			);
			return browser.send(sessionId, "Open my dev server and read it", TIMEOUT);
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
		sessionId,
		root,
		reportPath,
		served,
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
	await served(own.port);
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

/** The session's tabs as soon as `accept` takes them. */
const tabsWhen = (
	browser: Awaited<ReturnType<ProcessHarness["connect"]>>,
	sessionId: string,
	accept: (tabs: readonly BrowserTabEntry[]) => boolean,
) =>
	Effect.runPromise(
		browser.rpc.SubscribeBrowserTabs({}).pipe(
			Stream.map(({ tabs }) =>
				tabs.filter((tab) => tab.sessionId === sessionId),
			),
			Stream.filter(accept),
			Stream.runHead,
			Effect.map(Option.getOrThrow),
		),
	);

/** The agent pointers a full viewer of the tab is sent, from now on. */
const watchPointer = async (baseUrl: string, tabId: string) => {
	const ws = new WebSocket(
		`${baseUrl.replace("http", "ws")}${BROWSER_STREAM_PATH}?tabId=${tabId}&viewer=full&format=${BROWSER_STREAM_FORMAT}`,
	);
	const pointers: { x: number; y: number }[] = [];
	ws.on("message", (data: Buffer, isBinary: boolean) => {
		// Frames come as bytes; only the pointer matters here.
		if (isBinary) return;
		const message = JSON.parse(data.toString());
		if (message._tag === "agentPointer")
			pointers.push({ x: message.x, y: message.y });
	});
	await new Promise((resolve, reject) => {
		ws.once("open", resolve);
		ws.once("error", reject);
	});
	return { pointers, close: () => ws.close() };
};

it("Codex in plan mode fills and submits a form, reads the result back, is refused while the user drives, and Stop ends its wait with the tab still open", async () => {
	const { fixture, browser, sessionId, root, reportPath, served, send, reply } =
		await start("acts", true, acts);
	const own = await listen({ CONDUIT_SESSION_ID: sessionId }, GUESTBOOK);
	await served(own.port);
	const turn = send(own.port);
	const [tab] = await tabsWhen(browser, sessionId, (tabs) => tabs.length > 0);
	if (!tab) throw new Error("Codex opened no tab");
	const viewer = await watchPointer(fixture.baseUrl, tab.tabId);

	// Allow each of conduit's own asks in turn; the user takes the tab before the seventh.
	const asked: string[] = [];
	const answered = new Set<unknown>();
	for (let ask = 1; ask <= 8; ask++) {
		const request = await browser.waitFor(
			(frame) =>
				frame["type"] === "permission_pending" &&
				frame["sessionId"] === sessionId &&
				!answered.has(frame["requestId"]),
		);
		answered.add(request["requestId"]);
		asked.push(String(request["toolName"]));
		if (ask === 7) {
			const [current] = await tabsWhen(browser, sessionId, () => true);
			await Effect.runPromise(
				browser.rpc.SetBrowserDriver({
					tabId: tab.tabId,
					driver: "user",
					epoch: current?.driverEpoch ?? 0,
				}),
			);
		}
		await browser.answerApproval(request, "allow");
	}
	// The last wait is for text that never shows; Stop ends it.
	await browser.waitFor(
		(frame) =>
			frame["type"] === "session_detail" &&
			frame["sessionId"] === sessionId &&
			(frame["item"] as { part?: HistoryMessagePart } | undefined)?.part
				?.callID === "call_act_15",
	);
	await Effect.runPromise(
		browser.rpc.CancelSession({ sessionId, commandId: randomUUID() }),
	);
	await turn;
	viewer.close();

	const calls = acts.flatMap((row) =>
		row.dir === "in" && row.message?.method === "item/tool/call"
			? [row.message.id]
			: [],
	);
	const replies = calls.map((id) => reply(id));
	writeFileSync(
		join(root, "replies.json"),
		`${JSON.stringify(replies, null, 2)}\n`,
	);
	const texts = replies.map(({ contentItems }) => contentItems[0]?.text ?? "");
	const ok = (index: number) => {
		expect(replies[index]?.success, texts[index]).toBe(true);
		return JSON.parse(texts[index] ?? "{}");
	};
	const failed = (index: number) => {
		expect(replies[index]?.success).toBe(false);
		return texts[index];
	};
	const opened = ok(0);
	expect(opened.tabId).toBe(tab.tabId);
	ok(2);
	expect(ok(3).url).toBe(`http://localhost:${own.port}/signed`);
	ok(4);
	expect(ok(5).value).toBe("Thanks, Ada");
	expect(failed(6)).toBe(
		"The value is 70002 bytes as JSON, over the 64 KiB limit; return less, such as a slice or a count.",
	);
	ok(7);
	const navigated = ok(8);
	expect(navigated.visitId).toEqual(expect.stringMatching(/^visit-/));
	expect(navigated.visitId).not.toBe(opened.visitId);
	expect(failed(9)).toBe("e8: stale ref, snapshot again.");
	for (const [index, tool] of [
		[10, "browser_act"],
		[11, "browser_navigate"],
		[12, "browser_evaluate"],
	] as const)
		expect(failed(index)).toBe(
			`The user is driving this tab, so ${tool} did not run. browser_status says who drives.`,
		);
	expect(ok(13).driver).toBe("user");
	expect(failed(14)).toBe(
		"The Run was stopped before browser_wait_for finished; the tab is still open.",
	);

	expect(asked).toEqual([
		"browser_act",
		"browser_act",
		"browser_evaluate",
		"browser_evaluate",
		"browser_act",
		"browser_act",
		"browser_act",
		"browser_evaluate",
	]);
	expect(
		stored(fixture, sessionId, root)
			.filter(({ type }) => type === "permission.asked")
			.map(({ data }) => data["toolName"]),
	).toEqual(asked);
	// One pointer per act that ran: the textbox, the Sign button, then the hover's point.
	writeFileSync(
		join(root, "pointers.json"),
		`${JSON.stringify(viewer.pointers)}\n`,
	);
	expect(viewer.pointers).toHaveLength(3);
	expect(viewer.pointers[2]).toEqual({ x: 5, y: 5 });
	expect(
		(await tabsWhen(browser, sessionId, () => true)).map(({ tabId }) => tabId),
	).toEqual([tab.tabId]);
	await finish(fixture, reportPath);
});

it("Codex in plan mode asks before each dialog answer, never before resize or appearance, and its dark wins over the user's follow", async () => {
	const { fixture, browser, sessionId, root, reportPath, served, send, reply } =
		await start("dialogs", true, dialogsRecorded);
	const own = await listen(
		{ CONDUIT_SESSION_ID: sessionId, PAGE: DIALOGS_PAGE },
		DIALOGS_SERVER,
	);
	await served(own.port);
	const turn = send(own.port);
	// Each ask is allowed; at the first, the user picks follow for the tab Codex opened.
	const asks: Record<string, unknown>[] = [];
	for (const _ of [1, 2, 3]) {
		const ask = await browser.waitFor(
			(frame) =>
				frame["type"] === "permission_pending" &&
				frame["sessionId"] === sessionId &&
				!asks.some((seen) => seen["requestId"] === frame["requestId"]),
		);
		if (asks.length === 0)
			await Effect.runPromise(
				browser.rpc.SetBrowserTabAppearance({
					tabId: JSON.parse(
						reply(DIALOG_CALLS[0]).contentItems[0]?.text ?? "{}",
					).tabId,
					appearance: "follow",
				}),
			);
		asks.push(ask);
		await browser.answerApproval(ask, "allow");
	}
	await turn;

	const replies = DIALOG_CALLS.map(reply).map(({ success, contentItems }) => {
		const text = contentItems[0]?.text ?? "";
		return success ? JSON.parse(text) : { error: text };
	});
	writeFileSync(
		join(root, "replies.json"),
		`${JSON.stringify(replies, null, 2)}\n`,
	);
	const [opened, answered, dark, sized, read, signIn, accepted, dismissed] =
		replies;
	const confirm = { kind: "confirm", message: "Save your changes?" };
	expect(opened.dialog).toMatchObject(confirm);
	expect(answered.answered).toEqual({ ...confirm, accepted: true });
	expect(dark.appearance).toBe("dark");
	expect(sized.viewport).toEqual({ _tag: "size", width: 500, height: 700 });
	expect(read).toMatchObject({ appearance: "dark", dialog: null });
	expect(read.snapshot).toContain("confirmed true");
	expect(read.snapshot).toContain("dark page");
	expect(read.snapshot).toContain("sized 500x700");
	expect(read.snapshot).not.toContain("light page");
	const auth = {
		kind: "httpAuth",
		message: `localhost:${own.port} asks you to sign in.`,
	};
	expect(signIn.dialog).toMatchObject(auth);
	expect(accepted).toEqual({
		error: "An HTTP sign-in can only be dismissed: credentials are the user's.",
	});
	expect(dismissed.answered).toEqual({ ...auth, accepted: false });

	const events = stored(fixture, sessionId, root);
	expect(
		events
			.filter(({ type }) => type === "permission.asked")
			.map(({ data }) => data["toolName"]),
	).toEqual(["browser_dialog", "browser_dialog", "browser_dialog"]);
	await finish(fixture, reportPath);
});
