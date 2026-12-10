// Codex publishes a page with html_render: real Codex 0.172.0's recorded call, answered over the
// runner bridge by conduit's real Page Tool (1h0n3.9). Failure cases: Codex is not offered the
// tool, or still is with page tools off; anything but the Page Tool answers; the tool part sits
// under another name, lacks the page id or stores the raw item; nothing is published, or a page
// is with page tools off; a call in flight when the daemon drops waits out its 130 s budget; a
// stopped Run's call still publishes once its hold ends.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Effect } from "effect";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import {
	PAGE_DESKTOP_COLUMN_PX,
	PAGE_RUNNER_BRIDGE_TIMEOUT_MS,
} from "../../../src/lib/contracts/page-constants.js";
import type { AppServerTraceReport } from "../../../src/lib/provider/codex/app-server/trace-player.js";
import {
	codexModels,
	fixtureRows,
	rows,
	type StoredEvent,
	signedInCodexDiscoveryTrace,
	type TraceRow,
} from "../../helpers/codex-app-server.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const TIMEOUT = 90_000;
const RESULTS = "test-results/page-tools/codex";
const SHOWN =
	"The page is shown to the user above your reply. Do not restate or summarise it.";
const recorded = fixtureRows("codex-html-render");
const callAt = recorded.findIndex(
	(row) => row.message?.method === "item/tool/call",
);
const call = recorded[callAt]?.message;
const completedAt = recorded.findIndex(
	(row) =>
		row.message?.method === "item/completed" &&
		JSON.stringify(row.message.params?.["item"]).includes('"dynamicToolCall"'),
);
// The page id real Codex was given, which conduit's Page Tool must compute again.
const PAGE_ID = /\\"pageId\\":\\"([0-9a-f]{64})/.exec(
	JSON.stringify(recorded[callAt + 1]),
)?.[1];

let executable = "";
let harness: ProcessHarness | undefined;

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	executable = await installPageBrowser();
}, PAGE_BROWSER_INSTALL_TIMEOUT_MS);

afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

const failed = (text: string) => ({
	contentItems: [{ type: "inputText", text }],
	success: false,
});

/** The trace, with Codex's completed item carrying conduit's refusal instead of the page. */
const refused = (text: string, trace = recorded) =>
	trace.map((row) => {
		const params = row.message?.params;
		const item = params?.["item"];
		return row === recorded[completedAt] &&
			row.message &&
			params &&
			typeof item === "object" &&
			item !== null
			? {
					...row,
					message: {
						...row.message,
						params: { ...params, item: { ...item, ...failed(text) } },
					},
				}
			: row;
	});

// A daemon replaying signed-in Codex, launching the installed browser, with one Codex session
// about to replay `trace`.
const start = async (
	name: string,
	trace: readonly TraceRow[],
	options: { readonly pageTools?: false; readonly holdMs?: number } = {},
) => {
	const root = resolve(RESULTS, name);
	mkdirSync(root, { recursive: true });
	const reportPath = join(root, "trace-report.jsonl");
	const capturePath = join(root, "capture.jsonl");
	writeFileSync(reportPath, "");
	writeFileSync(capturePath, "");
	harness = ProcessHarness.create({
		dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
		// The hold's marker is a warning.
		...(options.holdMs ? { logLevel: "warn" as const } : {}),
	});
	const fixture = harness;
	const configPath = join(fixture.configDir, "daemon.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			...JSON.parse(readFileSync(configPath, "utf8")),
			pageBrowserPath: executable,
			...(options.pageTools === false && { pageTools: false }),
		}),
	);
	const tracePath = join(fixture.root, "codex-replay.jsonl");
	const writeTrace = (written: readonly TraceRow[]) =>
		writeFileSync(
			tracePath,
			`${written.map((row) => JSON.stringify(row)).join("\n")}\n`,
		);
	writeTrace(signedInCodexDiscoveryTrace());
	await fixture.restart({
		startupTimeoutMs: TIMEOUT,
		runnerStartupTimeoutMs: TIMEOUT,
		serviceEnvironment: {
			CONDUIT_CODEX_APP_SERVER_TRACE: tracePath,
			CONDUIT_CODEX_APP_SERVER_CAPTURE: capturePath,
			CONDUIT_CODEX_APP_SERVER_TRACE_REPORT: reportPath,
			...(options.holdMs
				? { CONDUIT_TEST_PAGE_PUBLISH_BEFORE_COMMIT_MS: String(options.holdMs) }
				: {}),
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
	const sessionId = await browser.createSession("Page", account.id, "codex", {
		modelId: "gpt-6.1-sol",
		contextWindow: "",
		permissionMode: "ask",
	});
	writeTrace(trace);
	const captured = () => rows<TraceRow>(capturePath);
	return {
		fixture,
		browser,
		sessionId,
		root,
		reportPath,
		/** Conduit's answer to the recorded call, as Codex received it. */
		reply: () =>
			captured().find(
				(row) =>
					row.dir === "out" &&
					row.message?.method === undefined &&
					row.message?.id === call?.id,
			)?.message?.result,
		threadStartTools: () =>
			captured().find(
				(row) => row.dir === "out" && row.message?.method === "thread/start",
			)?.message?.params?.["dynamicTools"],
		/** Sends without waiting for the turn to end. */
		submit: async () => {
			await browser.followSession(sessionId);
			const result = await Effect.runPromise(
				browser.rpc["input.submit"]({
					sessionId,
					originId: browser.originId,
					inputId: randomUUID(),
					delivery: "queue",
					text: "Say hello",
				}),
			);
			expect(result.ok).toBe(true);
		},
		/** Resolves once the daemon holds the call in flight, before it stores anything. */
		held: () =>
			// test-waits-allow polling: the hold shows only in the daemon's log.
			vi.waitFor(
				() => expect(fixture.logTail).toContain("page-publish-before-commit:"),
				{ timeout: TIMEOUT, interval: 20 },
			),
	};
};

/** The session's tool and page events and its stored pages, read from the daemon store. */
const stored = (fixture: ProcessHarness, sessionId: string, root: string) => {
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		const events: StoredEvent[] = db
			.prepare<[string], { type: string; data: string; metadata: string }>(
				"SELECT type, data, metadata FROM events WHERE session_id = ? AND type IN ('tool.started', 'tool.completed', 'page.published') ORDER BY sequence",
			)
			.all(sessionId)
			.map((event) => ({
				type: event.type,
				data: JSON.parse(event.data),
				metadata: JSON.parse(event.metadata),
			}));
		writeFileSync(
			join(root, "events.json"),
			`${JSON.stringify(events, null, 2)}\n`,
		);
		const partId = events.find(
			(event) =>
				event.type === "tool.started" &&
				event.data["toolName"] === "html_render",
		)?.data["partId"];
		const pages = db
			.prepare<
				[string],
				{ pageId: string; title: string; html: Buffer | null }
			>(
				"SELECT pages.page_id AS pageId, pages.title AS title, attachment_blobs.bytes AS html FROM pages LEFT JOIN attachment_blobs ON attachment_blobs.hash = pages.page_hash WHERE pages.session_id = ?",
			)
			.all(sessionId)
			.map((page) => ({ ...page, html: page.html?.toString("utf8") ?? null }));
		return {
			tool: events.filter(
				(event) => partId !== undefined && event.data["partId"] === partId,
			),
			published: events.filter((event) => event.type === "page.published"),
			pages,
		};
	} finally {
		db.close();
	}
};

/** Disposes the daemon, then checks the replay consumed the whole trace with no mismatch. */
const finish = async (fixture: ProcessHarness, reportPath: string) => {
	await fixture.dispose();
	harness = undefined;
	const reports = rows<AppServerTraceReport>(reportPath);
	expect(reports.length).toBeGreaterThan(0);
	for (const report of reports) {
		expect(report.consumed).toBe(report.total);
		expect(report.mismatches).toEqual([]);
	}
	return reports;
};

const evidence = (root: string, value: Record<string, unknown>) =>
	writeFileSync(
		join(root, "evidence.json"),
		`${JSON.stringify(value, null, 2)}\n`,
	);

it("a Codex agent's html_render call is answered by conduit's Page Tool, which publishes the page under the call's Run", async () => {
	expect(PAGE_ID).toMatch(/^[0-9a-f]{64}$/);
	const {
		fixture,
		browser,
		sessionId,
		root,
		reportPath,
		reply,
		threadStartTools,
	} = await start("published", recorded);
	await browser.send(sessionId, "Say hello", TIMEOUT);

	expect(threadStartTools()).toEqual([
		expect.objectContaining({
			type: "function",
			name: "conduit_server_mark",
		}),
		expect.objectContaining({ type: "function", name: "html_render" }),
		expect.objectContaining({ type: "function", name: "html_preview" }),
		expect.objectContaining({ type: "function", name: "browser_open" }),
		expect.objectContaining({ type: "function", name: "browser_status" }),
		expect.objectContaining({ type: "function", name: "browser_list" }),
		expect.objectContaining({ type: "function", name: "browser_snapshot" }),
		expect.objectContaining({ type: "function", name: "browser_navigate" }),
		expect.objectContaining({ type: "function", name: "browser_act" }),
		expect.objectContaining({ type: "function", name: "browser_evaluate" }),
		expect.objectContaining({ type: "function", name: "browser_wait_for" }),
		expect.objectContaining({ type: "function", name: "browser_close" }),
		expect.objectContaining({ type: "function", name: "browser_dialog" }),
		expect.objectContaining({ type: "function", name: "browser_resize" }),
		expect.objectContaining({
			type: "function",
			name: "browser_set_appearance",
		}),
		expect.objectContaining({ type: "function", name: "conduit_thread_read" }),
	]);
	const { tool, published, pages } = stored(fixture, sessionId, root);
	// Recorded under its canonical name, with the page id parsed out and the text of the reply
	// Codex reports back as its result rather than the raw item. In a replay that text is the
	// recorded one, from before publish ran the Page Check.
	const [started, completed] = tool;
	expect(tool).toHaveLength(2);
	expect(started?.data["toolName"]).toBe("html_render");
	expect(completed?.type).toBe("tool.completed");
	expect(completed?.data["refs"]).toEqual({ _tag: "page", pageId: PAGE_ID });
	const text = String(completed?.data["result"]);
	expect(recorded[completedAt]?.message?.params?.["item"]).toMatchObject({
		contentItems: [{ type: "inputText", text }],
	});
	expect(JSON.parse(text)).toMatchObject({ pageId: PAGE_ID, shown: SHOWN });
	// Conduit's own reply carries the Page Check of both themes.
	expect(reply()).toEqual({
		contentItems: [{ type: "inputText", text: expect.any(String) }],
		success: true,
	});
	const live = reply() as { contentItems: readonly { text: string }[] };
	expect(JSON.parse(live.contentItems[0]?.text ?? "")).toEqual({
		pageId: PAGE_ID,
		shown: SHOWN,
		check: expect.objectContaining({
			width: PAGE_DESKTOP_COLUMN_PX,
			loads: { light: expect.any(Object), dark: expect.any(Object) },
		}),
	});
	const runId = completed?.metadata["runId"];
	expect(runId).toEqual(expect.any(String));
	expect(published).toEqual([
		expect.objectContaining({
			data: expect.objectContaining({
				pageId: PAGE_ID,
				runId,
				title: "Release checklist",
			}),
		}),
	]);
	expect(pages).toEqual([
		{
			pageId: PAGE_ID,
			title: "Release checklist",
			html: expect.stringContaining("<h2>Release checklist</h2>"),
		},
	]);
	writeFileSync(join(root, "page.html"), pages[0]?.html ?? "");

	const reports = await finish(fixture, reportPath);
	evidence(root, {
		pageId: PAGE_ID,
		threadStartTools: threadStartTools(),
		reply: reply(),
		runId,
		pages: pages.map(({ pageId, title }) => ({ pageId, title })),
		reports,
	});
});

it("with page tools off in Daemon Settings, Codex is not offered html_render and a call publishes nothing", async () => {
	const off =
		"Page tools are turned off in conduit's Daemon Settings, so the page was not published.";
	const {
		fixture,
		browser,
		sessionId,
		root,
		reportPath,
		reply,
		threadStartTools,
	} = await start("turned-off", refused(off), { pageTools: false });
	await browser.send(sessionId, "Say hello", TIMEOUT);

	expect(threadStartTools()).toEqual([
		expect.objectContaining({
			type: "function",
			name: "conduit_server_mark",
		}),
		expect.objectContaining({ type: "function", name: "browser_open" }),
		expect.objectContaining({ type: "function", name: "browser_status" }),
		expect.objectContaining({ type: "function", name: "browser_list" }),
		expect.objectContaining({ type: "function", name: "browser_snapshot" }),
		expect.objectContaining({ type: "function", name: "browser_navigate" }),
		expect.objectContaining({ type: "function", name: "browser_act" }),
		expect.objectContaining({ type: "function", name: "browser_evaluate" }),
		expect.objectContaining({ type: "function", name: "browser_wait_for" }),
		expect.objectContaining({ type: "function", name: "browser_close" }),
		expect.objectContaining({ type: "function", name: "browser_dialog" }),
		expect.objectContaining({ type: "function", name: "browser_resize" }),
		expect.objectContaining({
			type: "function",
			name: "browser_set_appearance",
		}),
		expect.objectContaining({ type: "function", name: "conduit_thread_read" }),
	]);
	// The daemon reads the setting at call time too: a thread keeps the tools it started with.
	expect(reply()).toEqual(failed(off));
	const { tool, published, pages } = stored(fixture, sessionId, root);
	expect(published).toEqual([]);
	expect(pages).toEqual([]);
	expect(tool.at(-1)?.data).toEqual(expect.objectContaining({ result: off }));
	expect(tool.at(-1)?.data["refs"]).toBeUndefined();

	const reports = await finish(fixture, reportPath);
	evidence(root, {
		threadStartTools: threadStartTools(),
		reply: reply(),
		reports,
	});
});

it("a call in flight when the daemon drops fails at once, not after the runner's budget, and publishes nothing", async () => {
	const lost =
		"Conduit lost its connection while publishing this page. Call html_render again with the same page; a page already published shows once.";
	const { fixture, sessionId, root, reply, submit, held } = await start(
		"daemon-dropped",
		refused(lost),
		{ holdMs: TIMEOUT },
	);
	await submit();
	await held();
	expect(reply()).toBeUndefined();

	const dropped = performance.now();
	await fixture.kill();
	// test-waits-allow polling: with the daemon gone, its answer reaches only the app-server capture.
	await vi.waitFor(() => expect(reply()).toBeDefined(), {
		timeout: 10_000,
		interval: 20,
	});
	const waitedMs = performance.now() - dropped;
	expect(reply()).toEqual(failed(lost));
	expect(waitedMs).toBeLessThan(5_000);
	expect(waitedMs).toBeLessThan(PAGE_RUNNER_BRIDGE_TIMEOUT_MS);

	const { published, pages } = stored(fixture, sessionId, root);
	expect(published).toEqual([]);
	expect(pages).toEqual([]);
	evidence(root, { reply: reply(), waitedMs });
});

it("stopping the Run cancels its call in flight, which then publishes nothing", async () => {
	const stopped = "The Run was stopped, so the page was not published.";
	const HOLD_MS = 8_000;
	// The recording through the call and conduit's answer; then the stop, and Codex ending the
	// turn interrupted. A stop answers the Run's calls in flight before it sends the interrupt.
	const ended = recorded.at(-2);
	const endedParams = ended?.message?.params;
	const trace = refused(stopped, [
		...recorded.slice(0, completedAt + 1),
		{
			dir: "out",
			at: recorded[callAt]?.["at"],
			message: {
				method: "turn/interrupt",
				id: 99,
				params: {
					threadId: call?.params?.["threadId"],
					turnId: call?.params?.["turnId"],
				},
			},
		},
		{
			dir: "in",
			at: recorded[callAt]?.["at"],
			message: { id: 99, result: {} },
		},
		{
			...ended,
			message: {
				...ended?.message,
				params: {
					...endedParams,
					turn: {
						...(typeof endedParams?.["turn"] === "object"
							? endedParams["turn"]
							: {}),
						items: [],
						status: "interrupted",
					},
				},
			},
		},
		...recorded.slice(-1),
	]);
	const { fixture, browser, sessionId, root, reportPath, reply, submit, held } =
		await start("run-stopped", trace, { holdMs: HOLD_MS });
	await submit();
	await held();
	const holding = performance.now();
	expect(reply()).toBeUndefined();

	await Effect.runPromise(
		browser.rpc.CancelSession({ sessionId, commandId: randomUUID() }),
	);
	// The interrupted turn ends only after Codex has the answer.
	await browser.waitForTurnEnd(sessionId);
	const waitedMs = performance.now() - holding;
	expect(reply()).toEqual(failed(stopped));
	expect(waitedMs).toBeLessThan(HOLD_MS);

	// Past the end of its hold, the cancelled call has still stored nothing.
	await new Promise((done) =>
		// test-waits-allow real-wait: only outlasting the hold shows the cancelled call stored nothing.
		setTimeout(done, HOLD_MS + 1_000 - (performance.now() - holding)),
	);
	const { tool, published, pages } = stored(fixture, sessionId, root);
	expect(published).toEqual([]);
	expect(pages).toEqual([]);
	expect(tool.at(-1)?.data["refs"]).toBeUndefined();

	const reports = await finish(fixture, reportPath);
	evidence(root, { reply: reply(), waitedMs, reports });
});
