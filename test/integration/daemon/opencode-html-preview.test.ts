// OpenCode previews a page with html_preview, then publishes it with html_render: the pinned real
// OpenCode runs conduit's managed plugin against a scripted loopback model, and conduit's real Page
// Tool answers each call over the protected socket, loading the page in the pinned browser
// (1h0n3.21). Failure cases: the tools or the system line are not offered; the screenshots never
// reach the model request after html_preview, or are not the stored ones; a tool row loses its
// canonical name or typed id; page.previewed or page.published is missing or belongs to another
// Run; a screenshot's bytes or data URL reach an event or a stored REST payload.
//
// UPDATE_OPENCODE_PAGES_RECORDING=1 also writes the wire this run saw to
// test/e2e/fixtures/recorded/opencode-html-pages.opencode.json.gz, which
// test/integration/flows/opencode-html-pages-replay.integration.ts replays. Review it first.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { Effect, Layer, Option, Result, Schema, Stream } from "effect";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { PagePreviewedPayloadSchema } from "../../../src/lib/contracts/page.js";
import { PAGE_DESKTOP_COLUMN_PX } from "../../../src/lib/contracts/page-constants.js";
import { loadDaemonConfigResult } from "../../../src/lib/daemon/config-persistence.js";
import { makePageBrowserInstallLive } from "../../../src/lib/domain/daemon/Layers/page-browser-install-layer.js";
import {
	DaemonConfigRefLive,
	makeDaemonConfigFromOptions,
} from "../../../src/lib/domain/daemon/Services/daemon-config-ref.js";
import { PageBrowserInstall } from "../../../src/lib/domain/daemon/Services/page-browser-install.js";
import type {
	OpenCodeInteraction,
	OpenCodeRecording,
} from "../../e2e/fixtures/recorded/types.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { resolveRealOpenCode } from "../../helpers/real-opencode.js";

const TIMEOUT = 90_000;
const RESULTS = resolve("test-results/page-tools/opencode-preview");
const RECORDING = resolve(
	"test/e2e/fixtures/recorded/opencode-html-pages.opencode.json.gz",
);
const CACHE = join(
	process.cwd(),
	"node_modules",
	".cache",
	"conduit-page-browser",
);
const INSTANCE = "managed-test";
const PROMPT = "Preview the release checklist, then show it.";
const TITLE = "Release checklist";
const HTML = `<section style="font-family: var(--font-sans); color: var(--color-text)"><h2>${TITLE}</h2><ul><li>Schema drift clean</li><li>Replay green</li></ul></section>`;
const SYSTEM_LINE =
	"To show the user a chart, diagram, table or mockup, write it as an HTML page, check it with html_preview, then show it with html_render.";
// A 1x1 PNG: the recording keeps a screenshot's shape without its 100 KB.
const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

interface ChatRequest {
	readonly model: string;
	readonly stream?: boolean;
	readonly messages: readonly { role: string; content: unknown }[];
	readonly tools?: readonly { function: { name: string } }[];
}

/** Every image URL a chat request carries, in message order. */
const imageUrls = (request: ChatRequest) =>
	request.messages.flatMap(({ content }) =>
		Array.isArray(content)
			? content.flatMap((part: { image_url?: { url?: unknown } }) =>
					typeof part.image_url?.url === "string" ? [part.image_url.url] : [],
				)
			: [],
	);

/**
 * Calls html_preview, then html_render only if the request after the preview carries its
 * screenshots, then answers. The title model only ever names the session.
 */
const serveModel = async (requests: ChatRequest[]) => {
	const model = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += String(chunk);
		const input = JSON.parse(body) as ChatRequest;
		requests.push(input);
		const answered = input.messages.filter(
			({ role }) => role === "tool",
		).length;
		const call = (name: string) => ({
			role: "assistant",
			content: null,
			tool_calls: [
				{
					index: 0,
					id: `call_${name}`,
					type: "function",
					function: {
						name,
						arguments: JSON.stringify({ html: HTML, title: TITLE }),
					},
				},
			],
		});
		const delta =
			input.model !== "main"
				? { role: "assistant", content: TITLE }
				: answered === 0
					? call("html_preview")
					: answered === 1 &&
							imageUrls(input).some((url) =>
								url.startsWith("data:image/png;base64,"),
							)
						? call("html_render")
						: {
								role: "assistant",
								content:
									answered === 1 ? "No screenshot reached me." : "Published.",
							};
		const finish = "tool_calls" in delta ? "tool_calls" : "stop";
		const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
		const meta = {
			id: `pages-${requests.length}`,
			created: 1,
			model: input.model,
		};
		if (!input.stream) {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({
					...meta,
					object: "chat.completion",
					choices: [{ index: 0, message: delta, finish_reason: finish }],
					usage,
				}),
			);
			return;
		}
		const chunk = (choice: object, extra: object = {}) =>
			`data: ${JSON.stringify({ ...meta, object: "chat.completion.chunk", choices: [{ index: 0, ...choice }], ...extra })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(
			`${chunk({ delta, finish_reason: null })}${chunk({ delta: {}, finish_reason: finish }, { usage })}data: [DONE]\n\n`,
		);
	});
	await new Promise<void>((done) => model.listen(0, "127.0.0.1", done));
	const address = model.address();
	if (!address || typeof address === "string") throw new Error("No model port");
	const image = {
		tool_call: true,
		attachment: true,
		modalities: { input: ["text", "image"], output: ["text"] },
		limit: { context: 128_000, output: 4096 },
	};
	return {
		model,
		config: {
			enabled_providers: ["pages"],
			model: "pages/main",
			small_model: "pages/title",
			provider: {
				pages: {
					npm: "@ai-sdk/openai-compatible",
					options: {
						baseURL: `http://127.0.0.1:${address.port}/v1`,
						apiKey: "loopback",
					},
					models: {
						main: { name: "Pages loopback", ...image },
						title: { name: "Title", limit: { context: 16384, output: 64 } },
					},
				},
			},
		},
	};
};

/** The real OpenCode's own event stream and REST reads, for the replay recording. */
const tapOpenCode = async (port: number, auth: string, directory: string) => {
	const controller = new AbortController();
	const headers = {
		Authorization: auth,
		"accept-encoding": "identity",
		"x-opencode-directory": directory,
	};
	const events: { type: string; properties: Record<string, unknown> }[] = [];
	const reader = (
		await fetch(`http://127.0.0.1:${port}/global/event`, {
			headers,
			signal: controller.signal,
		})
	).body?.getReader();
	if (!reader) throw new Error("No OpenCode event stream");
	const pump = (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				buffer += decoder.decode(value, { stream: true });
				const blocks = buffer.split("\n\n");
				buffer = blocks.pop() ?? "";
				for (const line of blocks.flatMap((block) => block.split("\n"))) {
					if (!line.startsWith("data: ")) continue;
					const data = JSON.parse(line.slice(6)) as {
						payload?: (typeof events)[number];
					} & (typeof events)[number];
					const event = data.payload ?? data;
					// The global stream also carries `sync` events, which have no properties.
					if (event.type !== "server.heartbeat" && event.properties)
						events.push(event);
				}
			}
		} catch {
			// Aborted at the end.
		}
	})();
	return {
		events,
		read: async (path: string): Promise<unknown> => {
			const response = await fetch(`http://127.0.0.1:${port}${path}`, {
				headers,
				signal: AbortSignal.timeout(30_000),
			});
			expect(response.ok).toBe(true);
			return response.json();
		},
		stop: async () => {
			controller.abort();
			await pump;
		},
	};
};

let executable = "";
let harness: ProcessHarness | undefined;
let model: Server | undefined;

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
	model?.closeAllConnections();
	model?.close();
	model = undefined;
});

const decodePreviewed = Schema.decodeUnknownSync(PagePreviewedPayloadSchema);
const pngWidth = (png: Buffer) => png.readUInt32BE(16);
const sha256 = (bytes: Buffer) =>
	createHash("sha256").update(bytes).digest("hex");

// test-waits-allow timeout-override: a real OpenCode starts, fetching its model provider package on a cold cache, then the browser renders the page twice.
it("a real OpenCode agent's html_preview shows the model its screenshots, the html_render after it publishes, and no image bytes are stored", async () => {
	mkdirSync(RESULTS, { recursive: true });
	const requests: ChatRequest[] = [];
	const served = await serveModel(requests);
	model = served.model;
	const fixture = ProcessHarness.create({
		managedOpenCode: true,
		realOpenCode: resolveRealOpenCode(),
	});
	harness = fixture;
	const seed = Result.getOrThrowWith(
		loadDaemonConfigResult(fixture.configDir),
		(error) => error,
	);
	writeFileSync(
		join(fixture.configDir, "daemon.json"),
		JSON.stringify({
			...seed,
			pageBrowserPath: executable,
			instances: seed?.instances?.map((instance) => ({
				...instance,
				env: {
					...instance.env,
					OPENCODE_CONFIG_CONTENT: JSON.stringify(served.config),
				},
			})),
		}),
	);
	await fixture.restart({ startupTimeoutMs: TIMEOUT });
	const browser = await fixture.connect();
	// test-waits-allow polling: the real server takes a while to listen.
	await vi.waitFor(() => browser.startInstance(INSTANCE), {
		timeout: 60_000,
		interval: 500,
	});
	const sessionId = await browser.createSession(TITLE, INSTANCE, "opencode", {
		modelProviderId: "pages",
		modelId: "main",
	});
	const instance = Result.getOrThrowWith(
		loadDaemonConfigResult(fixture.configDir),
		(error) => error,
	)?.instances?.find(({ id }) => id === INSTANCE);
	if (!instance?.port) throw new Error("Managed OpenCode did not start");
	const tap = await tapOpenCode(
		instance.port,
		`Basic ${Buffer.from(`${instance.env?.["OPENCODE_SERVER_USERNAME"]}:${instance.env?.["OPENCODE_SERVER_PASSWORD"]}`).toString("base64")}`,
		fixture.projectDir,
	);
	await browser.send(sessionId, PROMPT, TIMEOUT);
	await tap.stop();

	// The model was offered both tools and the line saying when to use them.
	const main = requests.filter((request) => request.model === "main");
	expect(main.length).toBe(3);
	for (const request of main) {
		expect(request.tools?.map((tool) => tool.function.name)).toEqual(
			expect.arrayContaining(["html_preview", "html_render"]),
		);
		expect(
			JSON.stringify(request.messages.filter(({ role }) => role === "system")),
		).toContain(SYSTEM_LINE);
	}
	// The request after html_preview carried its screenshots, light then dark.
	const shown = imageUrls(main[1] as ChatRequest).map((url) => {
		expect(url).toMatch(/^data:image\/png;base64,/);
		return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
	});
	expect(shown).toHaveLength(2);

	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		const events = db
			.prepare<[string], { type: string; data: string; metadata: string }>(
				"SELECT type, data, metadata FROM events WHERE session_id = ? AND type IN ('tool.started', 'tool.completed', 'page.previewed', 'page.published') ORDER BY sequence",
			)
			.all(sessionId)
			.map((event) => ({
				type: event.type,
				data: JSON.parse(event.data) as Record<string, unknown>,
				metadata: JSON.parse(event.metadata) as Record<string, unknown>,
			}));
		writeFileSync(
			join(RESULTS, "events.json"),
			`${JSON.stringify(events, null, 2)}\n`,
		);
		// Canonical names on the rows, and the typed ids their row and card read.
		expect(
			events
				.filter((event) => event.type === "tool.started")
				.map((event) => event.data["toolName"]),
		).toEqual(["html_preview", "html_render"]);
		const completed = events.filter((event) => event.type === "tool.completed");
		expect(completed).toHaveLength(2);
		const [preview, render] = completed;
		const previewId = preview?.data["previewId"];
		const pageId = render?.data["pageId"];
		expect(previewId).toMatch(/^[0-9a-f]{64}$/);
		expect(pageId).toEqual(expect.any(String));
		expect(preview?.data).not.toHaveProperty("pageId");
		expect(render?.data).not.toHaveProperty("previewId");

		// page.previewed and page.published under the turn's Run, naming the shown screenshots.
		const runId = preview?.metadata["runId"];
		expect(runId).toEqual(expect.any(String));
		expect(render?.metadata["runId"]).toBe(runId);
		const previewed = events.filter((event) => event.type === "page.previewed");
		expect(previewed).toHaveLength(1);
		const data = decodePreviewed(previewed[0]?.data);
		expect(data).toMatchObject({
			runId,
			previewId,
			width: PAGE_DESKTOP_COLUMN_PX,
			appearance: "both",
		});
		const blob = db.prepare<[string], { mime: string; bytes: Buffer }>(
			"SELECT mime, bytes FROM attachment_blobs WHERE hash = ?",
		);
		const stored = [
			...(data.screenshots.light ?? []),
			...(data.screenshots.dark ?? []),
		].map(({ attachmentHash }) => blob.get(attachmentHash)?.bytes);
		expect(stored).toEqual(shown);
		for (const [index, png] of shown.entries()) {
			expect(pngWidth(png)).toBe(PAGE_DESKTOP_COLUMN_PX);
			writeFileSync(
				join(RESULTS, `${index === 0 ? "light" : "dark"}.png`),
				png,
			);
		}
		const published = events.filter((event) => event.type === "page.published");
		expect(published).toEqual([
			expect.objectContaining({
				data: expect.objectContaining({ runId, pageId, title: TITLE }),
			}),
		]);

		// No event, any session, and no stored REST payload holds image bytes.
		const inline = (table: string, column: string) =>
			db
				.prepare<[], { id: string }>(
					`SELECT rowid AS id FROM ${table} WHERE ${column} LIKE '%data:image%' OR ${column} LIKE '%iVBORw0KGgo%'`,
				)
				.all();
		expect({
			events: inline("events", "data"),
			eventMetadata: inline("events", "metadata"),
			messages: inline("messages", "rest_payload"),
			parts: inline("message_parts", "rest_payload"),
		}).toEqual({ events: [], eventMetadata: [], messages: [], parts: [] });

		// The wire, as OpenCode served it, for the replay.
		const providerSessionId = db
			.prepare<[string], { provider_sid: string }>(
				"SELECT provider_sid FROM sessions WHERE id = ?",
			)
			.get(sessionId)?.provider_sid;
		const session = (await tap.read(`/session/${providerSessionId}`)) as {
			id: string;
		};
		const messages = await tap.read(`/session/${session.id}/message`);
		const wire = JSON.stringify(messages);
		expect(wire).toContain('"attachments":[{');
		expect(wire).toContain("data:image/png;base64,");
		const query = `?directory=${encodeURIComponent(fixture.projectDir)}`;
		const rest = (
			method: string,
			path: string,
			responseBody: unknown,
			requestBody?: unknown,
			status = 200,
		): OpenCodeInteraction => ({
			kind: "rest",
			method,
			path: `${path}${query}`,
			...(requestBody !== undefined && { requestBody }),
			status,
			responseBody,
		});
		const recording: OpenCodeRecording = {
			name: "opencode-html-pages",
			recordedAt: new Date().toISOString(),
			opencodeVersion: (
				(await tap.read("/global/health")) as { version: string }
			).version,
			interactions: [
				{ kind: "sse", type: "server.connected", properties: {}, delayMs: 0 },
				rest("GET", "/path", await tap.read("/path")),
				rest("GET", "/session", []),
				rest("GET", "/session/status", {}),
				rest("GET", "/permission", []),
				rest("GET", "/question", []),
				rest("GET", "/provider", await tap.read("/provider")),
				rest("GET", "/agent", await tap.read("/agent")),
				rest("POST", "/session", session, { title: TITLE }),
				rest("GET", `/session/${session.id}`, session),
				rest(
					"POST",
					`/session/${session.id}/prompt_async`,
					"",
					{
						parts: [{ type: "text", text: PROMPT }],
						model: { providerID: "pages", modelID: "main" },
					},
					204,
				),
				...tap.events
					.filter(({ type }) => type !== "server.connected")
					.map(
						(event): OpenCodeInteraction => ({
							kind: "sse",
							...event,
							delayMs: 0,
						}),
					),
				rest("GET", `/session/${session.id}/message`, messages),
				rest("GET", "/session", [session]),
				rest("GET", "/session/status", {}),
			],
		};
		const recorded = JSON.stringify(recording, null, 1)
			.replaceAll(fixture.root, "/tmp/opencode-pages")
			.replaceAll(fixture.root.slice(1), "tmp/opencode-pages")
			.replaceAll(
				encodeURIComponent(fixture.root),
				encodeURIComponent("/tmp/opencode-pages"),
			)
			.replace(
				/data:image\/png;base64,[A-Za-z0-9+/=]+/g,
				`data:image/png;base64,${TINY_PNG}`,
			);
		writeFileSync(join(RESULTS, "wire.opencode.json.gz"), gzipSync(recorded));
		if (process.env["UPDATE_OPENCODE_PAGES_RECORDING"] === "1")
			writeFileSync(RECORDING, gzipSync(recorded));

		writeFileSync(
			join(RESULTS, "evidence.json"),
			`${JSON.stringify(
				{
					opencodeVersion: recording.opencodeVersion,
					previewId,
					pageId,
					runId,
					previewed: data,
					screenshots: shown.map(sha256),
					modelRequests: requests.map((request) => ({
						model: request.model,
						tools: request.tools?.map((tool) => tool.function.name) ?? [],
						roles: request.messages.map(({ role }) => role),
						images: imageUrls(request).map((url) =>
							sha256(Buffer.from(url.slice(url.indexOf(",") + 1), "base64")),
						),
					})),
				},
				null,
				2,
			)}\n`,
		);
	} finally {
		db.close();
	}
}, 240_000);
