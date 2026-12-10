// Codex previews a page with html_preview, then publishes it with html_render: real Codex
// 0.172.0's recorded calls, answered over the runner bridge by conduit's real Page Tool, which
// loads the page in the pinned browser (1h0n3.11). Failure cases: Codex is not offered
// html_preview; the reply's screenshots are not the stored ones; a screenshot's bytes or data URL
// reach the event store; page.previewed is missing, belongs to another Run or names blobs that
// were not stored; the tool part lacks the preview id; previewing the same page again in the Run
// loads it again or stores a second preview; the render after the preview publishes nothing.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Effect, Layer, Option, Schema, Stream } from "effect";
import { afterEach, beforeAll, expect, it } from "vitest";
import { PagePreviewedPayloadSchema } from "../../../src/lib/contracts/page.js";
import { PAGE_DESKTOP_COLUMN_PX } from "../../../src/lib/contracts/page-constants.js";
import { DaemonConfigFileLive } from "../../../src/lib/domain/daemon/Layers/daemon-config-file-layer.js";
import { DaemonSettingsLive } from "../../../src/lib/domain/daemon/Layers/daemon-settings-layer.js";
import { makePageBrowserInstallLive } from "../../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import { makeDaemonConfigFromOptions } from "../../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { PageBrowserInstall } from "../../../src/lib/domain/daemon/Services/page-browser-install.js";
import type { AppServerTraceReport } from "../../../src/lib/provider/codex/app-server/trace-player.js";
import {
	codexModels,
	fixtureRows,
	rows,
	type StoredEvent,
	signedInCodexDiscoveryTrace,
	type TraceRow,
} from "../../helpers/codex-app-server.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const TIMEOUT = 90_000;
const RESULTS = "test-results/page-tools/codex-preview";
const CACHE = join(
	process.cwd(),
	"node_modules",
	".cache",
	"conduit-page-browser",
);
const recorded = fixtureRows("codex-html-preview-render");
const isPreview = (row: TraceRow, method: string) =>
	row.message?.method === method &&
	JSON.stringify(row.message.params).includes('"html_preview"');
const startedAt = recorded.findIndex((row) => isPreview(row, "item/started"));
const callAt = recorded.findIndex((row) => isPreview(row, "item/tool/call"));
const completedAt = recorded.findIndex((row) =>
	isPreview(row, "item/completed"),
);
const callId = recorded[callAt]?.message?.id;
// The preview id real Codex was given, which conduit's Page Tool must compute again.
const PREVIEW_ID = /\\"previewId\\":\\"([0-9a-f]{64})/.exec(
	JSON.stringify(recorded[callAt + 1]),
)?.[1];
const AGAIN_ID = 100;

/** The trace with the model calling html_preview a second time, for the same page, before the render. */
const previewedTwice = () => {
	const again = recorded
		.slice(startedAt, completedAt + 1)
		.map((row): TraceRow => {
			const copy: TraceRow = JSON.parse(
				JSON.stringify(row).replaceAll(
					'"call_preview"',
					'"call_preview_again"',
				),
			);
			return copy.message?.id === callId && copy.message
				? { ...copy, message: { ...copy.message, id: AGAIN_ID } }
				: copy;
		});
	return [
		...recorded.slice(0, completedAt + 1),
		...again,
		...recorded.slice(completedAt + 1),
	];
};

let executable = "";
let harness: ProcessHarness | undefined;

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	const status = await Effect.runPromise(
		Effect.gen(function* () {
			const install = yield* PageBrowserInstall;
			return yield* install.changes.pipe(
				Stream.filter(
					(status) => status.state === "ready" || status.state === "failed",
				),
				Stream.runHead,
			);
		}).pipe(
			Effect.provide(
				makePageBrowserInstallLive(CACHE).pipe(
					Layer.provide(
						DaemonSettingsLive(makeDaemonConfigFromOptions({})).pipe(
							Layer.provide(DaemonConfigFileLive(CACHE)),
						),
					),
				),
			),
		),
	);
	if (Option.isNone(status) || status.value.state !== "ready")
		throw new Error(
			`the pinned page browser did not install: ${JSON.stringify(status)}`,
		);
	executable = status.value.executable;
}, 900_000);

afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

// A daemon replaying signed-in Codex, launching the installed browser, with one Codex session
// about to replay `trace`.
const start = async (name: string, trace: readonly TraceRow[]) => {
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
	await browser.send(sessionId, "Preview, then show the page", TIMEOUT);
	const captured = () => rows<TraceRow>(capturePath);
	return {
		fixture,
		sessionId,
		root,
		reportPath,
		/** Conduit's answer to the call with this request id, as Codex received it. */
		reply: (id: string | number | undefined) =>
			captured().find(
				(row) =>
					row.dir === "out" &&
					row.message?.method === undefined &&
					row.message?.id === id,
			)?.message?.result,
		threadStartTools: () =>
			captured().find(
				(row) => row.dir === "out" && row.message?.method === "thread/start",
			)?.message?.params?.["dynamicTools"],
	};
};

/** The session's page tool events, the screenshots they name and the pages it published. */
const stored = (fixture: ProcessHarness, sessionId: string, root: string) => {
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		const events: StoredEvent[] = db
			.prepare<[string], { type: string; data: string; metadata: string }>(
				"SELECT type, data, metadata FROM events WHERE session_id = ? AND type IN ('tool.started', 'tool.completed', 'page.previewed', 'page.published') ORDER BY sequence",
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
		const partIds = new Set(
			events
				.filter(
					(event) =>
						event.type === "tool.started" &&
						event.data["toolName"] === "html_preview",
				)
				.map((event) => event.data["partId"]),
		);
		const blobs = new Map(
			db
				.prepare<[], { hash: string; mime: string; bytes: Buffer }>(
					"SELECT hash, mime, bytes FROM attachment_blobs",
				)
				.all()
				.map(({ hash, ...blob }) => [hash, blob]),
		);
		return {
			previews: events.filter(
				(event) =>
					event.type === "tool.completed" && partIds.has(event.data["partId"]),
			),
			previewed: events.filter((event) => event.type === "page.previewed"),
			published: events.filter((event) => event.type === "page.published"),
			screenshot: (hash: string) => blobs.get(hash),
			pages: db
				.prepare<[string], { pageId: string; title: string }>(
					"SELECT page_id AS pageId, title FROM pages WHERE session_id = ?",
				)
				.all(sessionId),
			// The previews the html_preview row reads, projected from page.previewed.
			previewRows: db
				.prepare<[string], { preview: string }>(
					"SELECT preview FROM page_previews WHERE session_id = ?",
				)
				.all(sessionId)
				.map(({ preview }): unknown => JSON.parse(preview)),
			// Every event in the store, any session, that carries image bytes inline.
			inlineImages: db
				.prepare<[], { type: string }>(
					"SELECT type FROM events WHERE data LIKE '%data:image%' OR data LIKE '%iVBORw0KGgo%' OR metadata LIKE '%data:image%'",
				)
				.all(),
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

const decodeReply = Schema.decodeUnknownSync(
	Schema.Struct({
		contentItems: Schema.Array(
			Schema.Union([
				Schema.Struct({
					type: Schema.Literal("inputText"),
					text: Schema.String,
				}),
				Schema.Struct({
					type: Schema.Literal("inputImage"),
					imageUrl: Schema.String,
				}),
			]),
		),
		success: Schema.Literal(true),
	}),
);
const decodePreviewed = Schema.decodeUnknownSync(PagePreviewedPayloadSchema);

/** The reply's text and its images' bytes. */
const replyParts = (reply: unknown) => {
	const items = decodeReply(reply).contentItems;
	return {
		text: items.flatMap((item) => ("text" in item ? [item.text] : [])).join(""),
		images: items.flatMap((item) => {
			if (!("imageUrl" in item)) return [];
			expect(item.imageUrl).toMatch(/^data:image\/png;base64,/);
			return [
				Buffer.from(
					item.imageUrl.slice(item.imageUrl.indexOf(",") + 1),
					"base64",
				),
			];
		}),
	};
};

const pngWidth = (png: Buffer) => png.readUInt32BE(16);

it("a Codex agent's html_preview call loads the page in conduit's browser, stores its screenshots by reference, and the render after it publishes", async () => {
	expect(PREVIEW_ID).toMatch(/^[0-9a-f]{64}$/);
	const { fixture, sessionId, root, reportPath, reply, threadStartTools } =
		await start("previewed", recorded);

	expect(threadStartTools()).toEqual([
		expect.objectContaining({ name: "conduit_server_mark" }),
		expect.objectContaining({ name: "html_render" }),
		expect.objectContaining({ name: "html_preview" }),
		expect.objectContaining({ name: "browser_open" }),
		expect.objectContaining({ name: "browser_status" }),
		expect.objectContaining({ name: "browser_list" }),
		expect.objectContaining({ name: "browser_snapshot" }),
		expect.objectContaining({ name: "browser_navigate" }),
		expect.objectContaining({ name: "browser_act" }),
		expect.objectContaining({ name: "browser_evaluate" }),
		expect.objectContaining({ name: "browser_wait_for" }),
		expect.objectContaining({ name: "browser_close" }),
		expect.objectContaining({ name: "browser_dialog" }),
		expect.objectContaining({ name: "browser_resize" }),
		expect.objectContaining({ name: "browser_set_appearance" }),
		expect.objectContaining({ name: "conduit_thread_read" }),
	]);
	const {
		previews,
		previewed,
		previewRows,
		published,
		pages,
		screenshot,
		inlineImages,
	} = stored(fixture, sessionId, root);

	// The tool part carries the preview id and only the text of the reply
	// Codex reports back, which in a replay is the recorded one.
	const { text, images } = replyParts(reply(callId));
	expect(previews).toHaveLength(1);
	expect(previews[0]?.data["refs"]).toEqual({
		_tag: "preview",
		previewId: PREVIEW_ID,
	});
	expect(previews[0]?.data["result"]).toBe(
		replyParts(recorded[completedAt]?.message?.params?.["item"]).text,
	);
	expect(JSON.parse(String(text))).toEqual({
		previewId: PREVIEW_ID,
		appearance: "both",
		check: expect.objectContaining({ width: PAGE_DESKTOP_COLUMN_PX }),
	});

	// One page.previewed under the call's Run, naming the blobs the model was shown.
	const runId = previews[0]?.metadata["runId"];
	expect(runId).toEqual(expect.any(String));
	expect(previewed).toHaveLength(1);
	const data = decodePreviewed(previewed[0]?.data);
	expect(data).toMatchObject({
		runId,
		previewId: PREVIEW_ID,
		width: PAGE_DESKTOP_COLUMN_PX,
		appearance: "both",
	});
	for (const appearance of ["light", "dark"] as const)
		expect(data.check.loads[appearance]).toMatchObject({
			cut: false,
			uncaughtErrors: { entries: [] },
			failedRequests: { entries: [] },
		});
	const { light = [], dark = [] } = data.screenshots;
	expect(light).toHaveLength(1);
	expect(dark).toHaveLength(1);
	const blobs = [...light, ...dark].map(({ attachmentHash, mime }) => {
		expect(mime).toBe("image/png");
		const blob = screenshot(attachmentHash);
		expect(blob?.mime).toBe("image/png");
		return blob?.bytes ?? Buffer.alloc(0);
	});
	expect(images).toEqual(blobs);
	for (const [index, png] of blobs.entries()) {
		expect(pngWidth(png)).toBe(PAGE_DESKTOP_COLUMN_PX);
		writeFileSync(join(root, `${index === 0 ? "light" : "dark"}-1.png`), png);
	}

	// The transcript reads the preview from its projection, without the Run.
	const { runId: _runId, ...preview } = data;
	expect(previewRows).toEqual([preview]);

	// Neither Codex's completed item nor the reply leaves image bytes in any event.
	expect(inlineImages).toEqual([]);

	// The page then rendered is published as a card in the same Run.
	expect(published).toEqual([
		expect.objectContaining({
			data: expect.objectContaining({ runId, title: "Release checklist" }),
		}),
	]);
	expect(pages).toEqual([
		{
			pageId: published[0]?.data["pageId"],
			title: "Release checklist",
		},
	]);

	const reports = await finish(fixture, reportPath);
	writeFileSync(
		join(root, "evidence.json"),
		`${JSON.stringify({ previewId: PREVIEW_ID, runId, previewed: data, pages, reports }, null, 2)}\n`,
	);
});

it("previewing the same page again in the Run answers with the first preview and stores nothing new", async () => {
	const { fixture, sessionId, root, reportPath, reply } = await start(
		"previewed-twice",
		previewedTwice(),
	);
	const { previews, previewed, previewRows, inlineImages } = stored(
		fixture,
		sessionId,
		root,
	);
	const refs = { _tag: "preview", previewId: PREVIEW_ID };
	expect(previews.map((event) => event.data["refs"])).toEqual([refs, refs]);
	expect(previewed).toHaveLength(1);
	expect(previewRows).toHaveLength(1);
	const first = replyParts(reply(callId));
	expect(first.images).toHaveLength(2);
	expect(replyParts(reply(AGAIN_ID))).toEqual(first);
	expect(inlineImages).toEqual([]);
	await finish(fixture, reportPath);
});
