/**
 * OpenCode probe (conduit-test-1h0n3.2). Free: the pinned opencode 1.19.5 runs
 * against a scripted loopback chat-completions model, so no model reads the
 * image; the probe checks the bytes reach the next model request instead.
 * html_probe comes from opencode-probe-plugin.ts, loaded the way conduit loads
 * its own plugin (a file URL appended to OPENCODE_CONFIG_CONTENT.plugin).
 *
 * Run: node --import tsx scripts/spikes/html-pages-probe/opencode-probe.ts
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	compareEcho,
	findPng,
	loadPng,
	repo,
	TOOL_NAME,
	writeEvidence,
} from "./fixture.js";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const png = await loadPng();
const root = await realpath(
	await mkdtemp(join(tmpdir(), "html-probe-opencode-")),
);
const workspace = join(root, "workspace");
await mkdir(workspace, { recursive: true });

// ── Scripted loopback model ─────────────────────────────────────────────────
const modelRequests: Json[] = [];
const inference = createServer((request, response) => {
	const chunks: Buffer[] = [];
	request.on("data", (chunk: Buffer) => chunks.push(chunk));
	request.on("end", () => {
		const body: unknown = JSON.parse(
			Buffer.concat(chunks).toString("utf8") || "{}",
		);
		if (request.url !== "/v1/chat/completions" || !isObject(body)) {
			response.writeHead(404).end();
			return;
		}
		modelRequests.push(body);
		const messages = Array.isArray(body["messages"]) ? body["messages"] : [];
		const hasTools = Array.isArray(body["tools"]) && body["tools"].length > 0;
		const answered = messages.some((m) => isObject(m) && m["role"] === "tool");
		const delta =
			hasTools && !answered
				? {
						role: "assistant",
						content: null,
						tool_calls: [
							{
								index: 0,
								id: "call_probe_1",
								type: "function",
								function: {
									name: TOOL_NAME,
									arguments: JSON.stringify({ reason: "probe" }),
								},
							},
						],
					}
				: {
						role: "assistant",
						content: hasTools ? "Probe done." : "Probe title",
					};
		const meta = {
			id: `chatcmpl-${modelRequests.length}`,
			created: 0,
			model: body["model"],
		};
		const chunksOut = [
			{
				...meta,
				object: "chat.completion.chunk",
				choices: [{ index: 0, delta, finish_reason: null }],
			},
			{
				...meta,
				object: "chat.completion.chunk",
				choices: [
					{
						index: 0,
						delta: {},
						finish_reason: "tool_calls" in delta ? "tool_calls" : "stop",
					},
				],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			},
		];
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(
			`${chunksOut.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
		);
	});
});
inference.listen(0, "127.0.0.1");
await once(inference, "listening");
const inferenceAddress = inference.address();
if (!inferenceAddress || typeof inferenceAddress === "string")
	throw new Error("bind failed");

// ── OpenCode config: loopback provider, image input declared, probe plugin ──
const providerID = "probe";
const modelEntry = {
	name: "Probe loopback",
	tool_call: true,
	attachment: true,
	modalities: { input: ["text", "image"], output: ["text"] },
	limit: { context: 128_000, output: 4096 },
};
const main = `${providerID}/main`;
const auxiliary = `${providerID}/auxiliary`;
const config = {
	snapshot: false,
	plugin: [
		pathToFileURL(
			join(repo, "scripts/spikes/html-pages-probe/opencode-probe-plugin.ts"),
		).href,
	],
	model: main,
	small_model: auxiliary,
	enabled_providers: [providerID],
	agent: Object.fromEntries([
		...["build", "plan", "general", "explore"].map((name) => [
			name,
			{ model: main },
		]),
		...["title", "summary", "compaction"].map((name) => [
			name,
			{ model: auxiliary, description: name },
		]),
	]),
	provider: {
		[providerID]: {
			npm: "@ai-sdk/openai-compatible",
			options: {
				baseURL: `http://127.0.0.1:${inferenceAddress.port}/v1`,
				apiKey: "loopback-only",
			},
			models: {
				main: modelEntry,
				auxiliary: { ...modelEntry, tool_call: false },
			},
		},
	},
};

const port = await new Promise<number>((resolve) => {
	const probe = createNetServer().listen(0, "127.0.0.1", () => {
		const address = probe.address();
		probe.close(() => resolve(isObject(address) ? Number(address["port"]) : 0));
	});
});
const base = `http://127.0.0.1:${port}`;
let stderr = "";
const opencode = spawn(
	join(repo, "node_modules/.bin/opencode"),
	["serve", "--port", String(port), "--hostname", "127.0.0.1"],
	{
		cwd: workspace,
		env: {
			...process.env,
			XDG_DATA_HOME: join(root, "data"),
			XDG_CONFIG_HOME: join(root, "config"),
			XDG_CACHE_HOME: join(root, "cache"),
			XDG_STATE_HOME: join(root, "state"),
			OPENCODE_SERVER_PASSWORD: "",
			OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
		},
		stdio: ["ignore", "pipe", "pipe"],
	},
);
opencode.stderr.on("data", (chunk: Buffer) => {
	stderr = (stderr + chunk.toString("utf8")).slice(-4000);
});

const api = async (path: string, init?: { method: string; body: unknown }) => {
	const response = await fetch(`${base}${path}`, {
		...(init && {
			method: init.method,
			headers: { "content-type": "application/json" },
			body: JSON.stringify(init.body),
		}),
		signal: AbortSignal.timeout(90_000),
	});
	const text = await response.text();
	if (!response.ok)
		throw new Error(`${path}: ${response.status} ${text.slice(0, 500)}`);
	return JSON.parse(text) as unknown;
};

const evidence: Json = {
	opencodeVersion: "1.19.5",
	config: { ...config, provider: "loopback" },
	pngSha256: png.sha256,
};
const events: Json[] = [];
try {
	for (let i = 0; ; i++) {
		if (i > 60) throw new Error(`OpenCode never became healthy: ${stderr}`);
		const ok = await fetch(`${base}/global/health`, {
			signal: AbortSignal.timeout(2_000),
		}).then(
			(r) => r.ok,
			() => false,
		);
		if (ok) break;
		await new Promise((resolve) => setTimeout(resolve, 500));
	}

	// Conduit consumes the /event stream; capture the tool part as it arrives there.
	const stream = await fetch(`${base}/event`);
	const reader = stream.body?.getReader();
	// One streaming decoder: a chunk can end mid-character.
	const decoder = new TextDecoder();
	void (async () => {
		let buffer = "";
		for (;;) {
			const chunk = await reader?.read();
			if (!chunk || chunk.done) return;
			buffer += decoder.decode(chunk.value, { stream: true });
			const frames = buffer.split("\n\n");
			buffer = frames.pop() ?? "";
			for (const frame of frames)
				for (const line of frame.split("\n"))
					if (line.startsWith("data: ")) {
						const event: unknown = JSON.parse(line.slice(6));
						if (isObject(event)) events.push(event);
					}
		}
	})().catch(() => undefined);

	const session = await api("/session", { method: "POST", body: {} });
	if (!isObject(session) || typeof session["id"] !== "string")
		throw new Error("no session id");
	const sessionID = session["id"];
	evidence["promptResponse"] = await api(`/session/${sessionID}/message`, {
		method: "POST",
		body: {
			model: { providerID, modelID: "main" },
			parts: [{ type: "text", text: `Call ${TOOL_NAME} once, then say done.` }],
		},
	});
	const messages = await api(`/session/${sessionID}/message`);
	const parts = (Array.isArray(messages) ? messages : []).flatMap((m) =>
		isObject(m) && Array.isArray(m["parts"]) ? m["parts"] : [],
	);
	const toolPart = parts.find(
		(p) => isObject(p) && p["type"] === "tool" && p["tool"] === TOOL_NAME,
	);
	const state =
		isObject(toolPart) && isObject(toolPart["state"]) ? toolPart["state"] : {};
	const liveToolEvent = events
		.filter((e) => e["type"] === "message.part.updated")
		.map((e) =>
			isObject(e["properties"]) ? e["properties"]["part"] : undefined,
		)
		.find(
			(p) =>
				isObject(p) &&
				p["type"] === "tool" &&
				isObject(p["state"]) &&
				p["state"]["status"] === "completed",
		);
	const liveState =
		isObject(liveToolEvent) && isObject(liveToolEvent["state"])
			? liveToolEvent["state"]
			: {};
	const followUp = modelRequests.find(
		(r) =>
			Array.isArray(r["messages"]) &&
			r["messages"].some((m) => isObject(m) && m["role"] === "tool"),
	);
	const followUpMessages =
		isObject(followUp) && Array.isArray(followUp["messages"])
			? followUp["messages"]
			: [];
	const toolMessageIndex = followUpMessages.findIndex(
		(m) => isObject(m) && m["role"] === "tool",
	);
	const toolMessage = followUpMessages[toolMessageIndex];
	const toolContent = isObject(toolMessage)
		? toolMessage["content"]
		: undefined;
	const toolText =
		typeof toolContent === "string"
			? toolContent
			: Array.isArray(toolContent)
				? toolContent
						.flatMap((c) =>
							isObject(c) && typeof c["text"] === "string" ? [c["text"]] : [],
						)
						.join("")
				: undefined;
	Object.assign(evidence, {
		storedToolPart: toolPart,
		storedEchoComparison: compareEcho(state["output"]),
		storedPngFoundAt: findPng(state, png.sha256),
		liveToolPart: liveToolEvent,
		liveEchoComparison: compareEcho(liveState["output"]),
		livePngFoundAt: findPng(liveState, png.sha256),
		modelRequests: modelRequests.map((r) => ({
			model: r["model"],
			toolNames: Array.isArray(r["tools"])
				? r["tools"].map((t) =>
						isObject(t) && isObject(t["function"]) ? t["function"]["name"] : t,
					)
				: null,
			messageRoles: Array.isArray(r["messages"])
				? r["messages"].map((m) => (isObject(m) ? m["role"] : m))
				: null,
		})),
		followUpMessagesFromToolOn: followUpMessages.slice(toolMessageIndex),
		followUpTextComparison: compareEcho(toolText),
		followUpPngFoundAt: findPng(followUpMessages, png.sha256),
	});
} catch (error) {
	evidence["error"] = String(error);
} finally {
	evidence["stderr"] = stderr;
	opencode.kill("SIGTERM");
	inference.closeAllConnections();
	inference.close();
	console.log(await writeEvidence("opencode.json", evidence));
	const facts = (key: string) => {
		const value = evidence[key];
		return isObject(value) ? value["identical"] : undefined;
	};
	console.log(
		JSON.stringify({
			error: evidence["error"],
			storedEchoIdentical: facts("storedEchoComparison"),
			liveEchoIdentical: facts("liveEchoComparison"),
			storedPng: evidence["storedPngFoundAt"],
			livePng: evidence["livePngFoundAt"],
			followUpTextIdentical: facts("followUpTextComparison"),
			followUpPng: evidence["followUpPngFoundAt"],
			requests: evidence["modelRequests"],
		}),
	);
}
process.exit(0);
