// Cursor previews a page with html_preview, then publishes it with html_render: real Cursor SDK
// 1.3.1's recorded calls (grok-4.7), replayed through a detached runner whose custom tools are
// answered by conduit's real Page Tool in the pinned browser (1h0n3.20). Failure cases: Cursor is
// not offered the page tools, or is offered them while they are off; a call never reaches the Page
// Tool or runs outside the turn's Run; the reply's screenshots are not the stored ones; Cursor's
// MCP names reach the tool rows; the rows lack the preview or page id; image bytes from the reply
// or from Cursor's completed tool call reach the event store; nothing is previewed or published.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Effect, Layer, Option, Schema, Stream } from "effect";
import { afterEach, beforeAll, expect, it } from "vitest";
import { PagePreviewedPayloadSchema } from "../../../src/lib/contracts/page.js";
import { PAGE_DESKTOP_COLUMN_PX } from "../../../src/lib/contracts/page-constants.js";
import { makePageBrowserInstallLive } from "../../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import {
	DaemonConfigRefLive,
	makeDaemonConfigFromOptions,
} from "../../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { PageBrowserInstall } from "../../../src/lib/domain/daemon/Services/page-browser-install.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

interface TraceRow {
	readonly kind?: string;
	readonly data?: Record<string, unknown>;
}
interface StoredEvent {
	readonly type: string;
	readonly data: Record<string, unknown>;
	readonly metadata: Record<string, unknown>;
}

const TIMEOUT = 90_000;
const RESULTS = "test-results/page-tools/cursor";
const FIXTURE = resolve(
	"test/fixtures/cursor-sdk-traces/html-preview-render.jsonl",
);
const CACHE = join(
	process.cwd(),
	"node_modules",
	".cache",
	"conduit-page-browser",
);
const rows = (path: string): TraceRow[] =>
	readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line): TraceRow => JSON.parse(line));
const customResult = (trace: readonly TraceRow[], toolName: string) =>
	trace.find(
		(row) =>
			row.kind === "custom.result" && row.data?.["toolName"] === toolName,
	)?.data?.["result"];

const decodeReply = Schema.decodeUnknownSync(
	Schema.Struct({
		content: Schema.Array(
			Schema.Union([
				Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
				Schema.Struct({
					type: Schema.Literal("image"),
					data: Schema.String,
					mimeType: Schema.Literal("image/png"),
				}),
			]),
		),
	}),
);
const decodePreviewed = Schema.decodeUnknownSync(PagePreviewedPayloadSchema);

/** The reply's text and its images' bytes. */
const replyParts = (reply: unknown) => {
	const { content } = decodeReply(reply);
	return {
		text: content
			.flatMap((item) => ("text" in item ? [item.text] : []))
			.join(""),
		images: content.flatMap((item) =>
			"data" in item ? [Buffer.from(item.data, "base64")] : [],
		),
	};
};

const recorded = rows(FIXTURE);
// The ids real Cursor was given, which conduit's Page Tool must compute again.
const RECORDED_PREVIEW = replyParts(
	customResult(recorded, "html_preview"),
).text;
const RECORDED_PAGE = replyParts(customResult(recorded, "html_render")).text;
const PREVIEW_ID = JSON.parse(RECORDED_PREVIEW).previewId;
const PAGE_ID = JSON.parse(RECORDED_PAGE).pageId;

let executable = "";
let harness: ProcessHarness | undefined;

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	const status = await Effect.runPromise(
		Effect.gen(function* () {
			const install = yield* PageBrowserInstall;
			yield* install.followSettings;
			return yield* install.changes.pipe(
				Stream.filter(
					(status) => status.state === "ready" || status.state === "failed",
				),
				Stream.runHead,
			);
		}).pipe(
			Effect.provide(
				makePageBrowserInstallLive(CACHE).pipe(
					Layer.provide(DaemonConfigRefLive(makeDaemonConfigFromOptions({}))),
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

// A daemon replaying the capture through a Cursor runner that launches the installed browser.
const start = async (name: string, pageTools: boolean) => {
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
			...(pageTools ? {} : { pageTools: false }),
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
		},
	});
	const { addedInstanceId } = await fixture.requestRpc({
		_tag: "AddInstance",
		name: "Cursor page tools replay",
		driver: "cursor",
	});
	if (!addedInstanceId) throw new Error("Missing Cursor account");
	const browser = await fixture.connect();
	const sessionId = await browser.createSession(
		"Page",
		addedInstanceId,
		"cursor",
		{ modelId: "grok-4.7", contextWindow: "", permissionMode: "ask" },
	);
	await browser.send(sessionId, "Preview, then show the page", TIMEOUT);
	const captured = () => rows(capturePath);
	return {
		fixture,
		sessionId,
		root,
		/** Conduit's answer to the tool's call, as Cursor received it. */
		reply: (toolName: string) => customResult(captured(), toolName),
		customTools: () =>
			(
				captured().find((row) => row.kind === "create.options")?.data?.[
					"local"
				] as { customTools?: unknown } | undefined
			)?.customTools,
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
		const blobs = new Map(
			db
				.prepare<[], { hash: string; mime: string; bytes: Buffer }>(
					"SELECT hash, mime, bytes FROM attachment_blobs",
				)
				.all()
				.map(({ hash, ...blob }) => [hash, blob]),
		);
		return {
			started: events.filter((event) => event.type === "tool.started"),
			completed: events.filter((event) => event.type === "tool.completed"),
			previewed: events.filter((event) => event.type === "page.previewed"),
			published: events.filter((event) => event.type === "page.published"),
			screenshot: (hash: string) => blobs.get(hash),
			pages: db
				.prepare<[string], { pageId: string; title: string }>(
					"SELECT page_id AS pageId, title FROM pages WHERE session_id = ?",
				)
				.all(sessionId),
			previewRows: db
				.prepare<[string], { preview: string }>(
					"SELECT preview FROM page_previews WHERE session_id = ?",
				)
				.all(sessionId)
				.map(({ preview }): unknown => JSON.parse(preview)),
			// Every event in the store carrying image bytes inline: a data URL, base64 PNG, or
			// the PNG signature of Cursor's Uint8Array image as JSON.
			inlineImages: db
				.prepare<[], { type: string }>(
					`SELECT type FROM events WHERE data LIKE '%data:image%' OR data LIKE '%iVBORw0KGgo%' OR data LIKE '%"0":137,"1":80%' OR metadata LIKE '%data:image%'`,
				)
				.all(),
		};
	} finally {
		db.close();
	}
};

const pngWidth = (png: Buffer) => png.readUInt32BE(16);

it("a Cursor agent's html_preview and html_render calls reach conduit's Page Tool under the turn's Run, and only text is stored", async () => {
	expect(PREVIEW_ID).toMatch(/^[0-9a-f]{64}$/);
	expect(PAGE_ID).toMatch(/^[0-9a-f]{64}$/);
	const { fixture, sessionId, root, reply, customTools } = await start(
		"replay",
		true,
	);
	expect(customTools()).toEqual(["ask_user", "html_render", "html_preview"]);
	const {
		started,
		completed,
		previewed,
		previewRows,
		published,
		pages,
		screenshot,
		inlineImages,
	} = stored(fixture, sessionId, root);

	// The tool rows carry the canonical names, the ids and only the reply's text.
	expect(started.map((event) => event.data["toolName"])).toEqual([
		"html_preview",
		"html_render",
	]);
	expect(completed.map((event) => event.data["result"])).toEqual([
		RECORDED_PREVIEW,
		RECORDED_PAGE,
	]);
	expect(completed[0]?.data["previewId"]).toBe(PREVIEW_ID);
	expect(completed[1]?.data["pageId"]).toBe(PAGE_ID);

	// Conduit's own reply to the preview, as Cursor's model received it.
	const preview = replyParts(reply("html_preview"));
	expect(JSON.parse(preview.text)).toEqual({
		previewId: PREVIEW_ID,
		appearance: "both",
		check: expect.objectContaining({ width: PAGE_DESKTOP_COLUMN_PX }),
	});
	expect(JSON.parse(replyParts(reply("html_render")).text)).toMatchObject({
		pageId: PAGE_ID,
	});

	// One page.previewed under the turn's Run, naming the blobs the model was shown.
	const runId = completed[0]?.metadata["runId"];
	expect(runId).toEqual(expect.any(String));
	expect(previewed).toHaveLength(1);
	const data = decodePreviewed(previewed[0]?.data);
	expect(data).toMatchObject({
		runId,
		previewId: PREVIEW_ID,
		width: PAGE_DESKTOP_COLUMN_PX,
		appearance: "both",
	});
	const { light = [], dark = [] } = data.screenshots;
	expect(light).toHaveLength(1);
	expect(dark).toHaveLength(1);
	const blobs = [...light, ...dark].map(({ attachmentHash }) => {
		const blob = screenshot(attachmentHash);
		expect(blob?.mime).toBe("image/png");
		return blob?.bytes ?? Buffer.alloc(0);
	});
	expect(preview.images).toEqual(blobs);
	for (const [index, png] of blobs.entries()) {
		expect(pngWidth(png)).toBe(PAGE_DESKTOP_COLUMN_PX);
		writeFileSync(join(root, `${index === 0 ? "light" : "dark"}-1.png`), png);
	}

	// The transcript reads the preview from its projection, without the Run.
	const { runId: _runId, ...projected } = data;
	expect(previewRows).toEqual([projected]);

	// Neither conduit's reply nor Cursor's completed tool call leaves image bytes in any event.
	expect(inlineImages).toEqual([]);

	// The render publishes a card in the same Run.
	expect(published).toEqual([
		expect.objectContaining({
			data: expect.objectContaining({
				runId,
				pageId: PAGE_ID,
				title: "Release checklist",
			}),
		}),
	]);
	expect(pages).toEqual([{ pageId: PAGE_ID, title: "Release checklist" }]);
	writeFileSync(
		join(root, "evidence.json"),
		`${JSON.stringify({ previewId: PREVIEW_ID, pageId: PAGE_ID, runId, customTools: customTools(), previewed: data, pages }, null, 2)}\n`,
	);
});

it("with page tools off, Cursor is not offered them and nothing is previewed or published", async () => {
	const { fixture, sessionId, root, reply, customTools } = await start(
		"turned-off",
		false,
	);
	expect(customTools()).toEqual(["ask_user"]);
	expect(reply("html_preview")).toBeUndefined();
	expect(reply("html_render")).toBeUndefined();
	const { previewed, previewRows, published, pages } = stored(
		fixture,
		sessionId,
		root,
	);
	expect({ previewed, previewRows, published, pages }).toEqual({
		previewed: [],
		previewRows: [],
		published: [],
		pages: [],
	});
});
