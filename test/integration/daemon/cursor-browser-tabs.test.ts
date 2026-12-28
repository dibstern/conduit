// Cursor opens its session's dev server in a Browser Tab, reads it, clicks its button and reads the
// result: real Cursor SDK 1.5.5's recorded calls (grok-4.7), in plan mode, replayed through a
// detached runner whose custom tools are answered by conduit's real Browser Tools in the pinned
// browser (6zn97.19). Failure cases: Cursor is not offered the Browser Tools, or is offered them
// while Daemon Settings has them off; a call never reaches them, or runs with the recorded tab id;
// the open misses the session's server; the click runs before conduit's prompt is answered, or
// another tool asks; the tool rows carry Cursor's MCP names, no tab and Page Visit ids, or the
// recorded ones; the last snapshot lacks the click's result; with the tools off, a tab opens.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Effect, Option, Stream } from "effect";
import { afterEach, beforeAll, expect, it } from "vitest";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";
import {
	COUNTER_CLICKED,
	serveCounter,
} from "../../helpers/session-dev-server.js";

interface TraceRow {
	readonly kind?: string;
	readonly data?: Record<string, unknown>;
}

const TIMEOUT = 90_000;
const RESULTS = "test-results/page-tools/cursor-browser";
const FIXTURE = resolve(
	"test/fixtures/cursor-sdk-traces/browser-open-act.jsonl",
);
/** The port the session's dev server had when the trace was captured. */
const RECORDED_PORT = "56334";
const RECORDED_TAB = "tab-690d6de4-b2a8-45b2-9f48-3398b38238e9";
const BROWSER_TOOLS = [
	"browser_open",
	"browser_snapshot",
	"browser_act",
	"browser_evaluate",
	"browser_dialog",
];
const rows = (path: string): TraceRow[] =>
	readAppendedText(path)
		.split("\n")
		.filter(Boolean)
		.map((line): TraceRow => JSON.parse(line));
/** The text of each of conduit's answers to `toolName`, as Cursor received them. */
const replies = (trace: readonly TraceRow[], toolName: string) =>
	trace.flatMap((row) =>
		row.kind === "custom.result" && row.data?.["toolName"] === toolName
			? [
					(row.data["result"] as { content: { text: string }[] }).content[0]
						?.text ?? "",
				]
			: [],
	);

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

// A daemon replaying the capture with Browser tools `on`, a plan-mode Cursor session, and the
// counter page served as that session's dev server.
const start = async (name: string, on: boolean) => {
	const root = resolve(RESULTS, name);
	mkdirSync(root, { recursive: true });
	const capturePath = join(root, "capture.jsonl");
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
	const tracePath = join(fixture.root, "cursor-replay.jsonl");
	writeFileSync(tracePath, readFileSync(FIXTURE));
	await fixture.restart({
		startupTimeoutMs: TIMEOUT,
		runnerStartupTimeoutMs: TIMEOUT,
		serviceEnvironment: {
			CONDUIT_CURSOR_SDK_TRACE: tracePath,
			CONDUIT_CURSOR_SDK_CAPTURE: capturePath,
			CONDUIT_PORT_WATCH_INTERVAL_MS: "200",
			CONDUIT_PORT_WATCH_HOLD_MS: "0",
		},
	});
	const { addedInstanceId } = await fixture.requestRpc({
		_tag: "AddInstance",
		name: "Cursor browser tools replay",
		driver: "cursor",
	});
	if (!addedInstanceId) throw new Error("Missing Cursor account");
	const browser = await fixture.connect();
	await browser.followSessions();
	const sessionId = await browser.createSession(
		"Browser",
		addedInstanceId,
		"cursor",
		{ modelId: "grok-4.7", contextWindow: "", permissionMode: "plan" },
	);
	const server = await serveCounter(sessionId);
	servers.push(server.pid);
	await browser.waitFor(
		(frame) =>
			frame["type"] === "session_row" &&
			frame["id"] === sessionId &&
			((frame["servers"] ?? []) as readonly { port: number }[]).some(
				({ port }) => port === server.port,
			),
	);
	// The recording, its server's port now this one's.
	writeFileSync(
		tracePath,
		readFileSync(FIXTURE, "utf8").replaceAll(
			RECORDED_PORT,
			String(server.port),
		),
	);
	const captured = () => rows(capturePath);
	return {
		fixture,
		browser,
		sessionId,
		root,
		port: server.port,
		captured,
		send: () =>
			browser.send(sessionId, "Open my dev server and click Add one", TIMEOUT),
		/** The session's tabs, as conduit lists them now. */
		tabs: () =>
			Effect.runPromise(
				browser.rpc.SubscribeBrowserTabs({}).pipe(
					Stream.map(({ tabs }) =>
						tabs.filter((tab) => tab.sessionId === sessionId),
					),
					Stream.runHead,
					Effect.map(Option.getOrThrow),
				),
			),
		customTools: () =>
			(
				captured().find((row) => row.kind === "create.options")?.data?.[
					"local"
				] as { customTools?: readonly string[] } | undefined
			)?.customTools ?? [],
	};
};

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

it("Cursor in plan mode opens its session's server, clicks Add one only once conduit's prompt is allowed, and reads the result", async () => {
	const {
		fixture,
		browser,
		sessionId,
		root,
		port,
		captured,
		send,
		tabs,
		customTools,
	} = await start("replay", true);
	const turn = send();
	const ask = await browser.waitFor(
		(frame) =>
			frame["type"] === "permission_pending" &&
			frame["sessionId"] === sessionId,
	);
	expect(ask["toolName"]).toBe("browser_act");
	// The click waits on the answer.
	expect(replies(captured(), "browser_act")).toEqual([]);
	await browser.answerApproval(ask, "allow");
	await turn;

	expect(customTools()).toEqual(expect.arrayContaining(BROWSER_TOOLS));
	const trace = captured();
	const [opened = "{}"] = replies(trace, "browser_open");
	const tab = JSON.parse(opened);
	expect(tab).toMatchObject({
		tabId: expect.stringMatching(/^tab-/),
		visitId: expect.stringMatching(/^visit-/),
		url: `http://localhost:${port}/`,
		driver: "agent",
	});
	expect(tab.tabId).not.toBe(RECORDED_TAB);
	expect((await tabs()).map(({ tabId }) => tabId)).toEqual([tab.tabId]);
	const snapshots = replies(trace, "browser_snapshot").map(
		(text) => JSON.parse(text) as { tabId: string; snapshot: string },
	);
	expect(snapshots.map(({ tabId }) => tabId)).toEqual([tab.tabId, tab.tabId]);
	expect(snapshots[0]?.snapshot).toContain('button "Add one"');
	expect(snapshots[0]?.snapshot).not.toContain(COUNTER_CLICKED);
	expect(snapshots[1]?.snapshot).toContain(COUNTER_CLICKED);
	writeFileSync(
		join(root, "snapshots.json"),
		`${JSON.stringify(snapshots, null, 2)}\n`,
	);

	const events = stored(fixture, sessionId, root);
	expect(
		events
			.filter(({ type }) => type === "permission.asked")
			.map(({ data }) => data["toolName"]),
	).toEqual(["browser_act"]);
	expect(
		events
			.filter(({ type }) => type === "tool.started")
			.map(({ data }) => data["toolName"]),
	).toEqual([
		"browser_open",
		"browser_snapshot",
		"browser_act",
		"browser_snapshot",
	]);
	const browserTab = {
		_tag: "browserTab",
		tabId: tab.tabId,
		visitId: tab.visitId,
	};
	expect(
		events
			.filter(({ type }) => type === "tool.completed")
			.map(({ data }) => data["refs"]),
	).toEqual([browserTab, browserTab, browserTab, browserTab]);
});

it("with Browser tools off in Daemon Settings, Cursor is not offered them, so the replay's calls do not run and no tab opens", async () => {
	const { fixture, sessionId, root, captured, send, tabs, customTools } =
		await start("off", false);
	await send();

	expect(customTools().filter((name) => name.startsWith("browser_"))).toEqual(
		[],
	);
	expect(
		captured().filter(
			(row) => row.kind === "custom.start" || row.kind === "custom.result",
		),
	).toEqual([]);
	expect(await tabs()).toEqual([]);
	expect(
		stored(fixture, sessionId, root).filter(
			({ type }) => type === "permission.asked",
		),
	).toEqual([]);
});
