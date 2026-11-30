/**
 * Codex probe (conduit-test-1h0n3.2). Free: a real `codex app-server` talks to a
 * loopback mock Responses API, so no model reads the image; the probe checks the
 * bytes reach the next model request instead.
 *
 * 1. thread/start declares html_probe as a dynamic tool; the reply carries
 *    PROBE_TEXT (inputText) and codeword.png (inputImage).
 * 2. A fresh app-server process resumes the thread without dynamicTools.
 * 3. Another fresh process resumes with dynamicTools, a field the resume schema lacks.
 * 4. A fresh process forks the thread (excludeTurns, as the adapter does) without
 *    dynamicTools, a field the fork schema also lacks.
 * 5. A second thread starts without dynamicTools; fresh processes resume and fork
 *    it with them: can either add a tool to a thread that never declared it?
 *
 * Run: node --import tsx scripts/spikes/html-pages-probe/codex-probe.ts
 */
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	compareEcho,
	findPng,
	loadPng,
	PROBE_TEXT,
	TOOL_DESCRIPTION,
	TOOL_NAME,
	writeEvidence,
} from "./fixture.js";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const binary = process.env["CONDUIT_CODEX_BINARY"] ?? "codex";
const codexVersion = execFileSync(binary, ["--version"]).toString().trim();
const model = "gpt-5.4";
const png = await loadPng();
const root = await realpath(await mkdtemp(join(tmpdir(), "html-probe-codex-")));
const codexHome = join(root, "codex-home");
const workspace = join(root, "workspace");
await mkdir(codexHome, { recursive: true });
await mkdir(workspace, { recursive: true });

const toolSpec = {
	type: "function",
	name: TOOL_NAME,
	description: TOOL_DESCRIPTION,
	inputSchema: {
		type: "object",
		properties: { reason: { type: "string" } },
		required: ["reason"],
		additionalProperties: false,
	},
};

// ── Mock Responses API ──────────────────────────────────────────────────────
let phase = "start";
const modelRequests: { phase: string; body: Json }[] = [];
const usage = { input_tokens: 19, output_tokens: 13, total_tokens: 32 };

const toolCallEvents = (n: number) => {
	const args = JSON.stringify({ reason: "probe" });
	const item = {
		type: "function_call",
		id: `fc_probe_${n}`,
		call_id: `call_probe_${n}`,
		name: TOOL_NAME,
		arguments: args,
	};
	return [
		{ type: "response.created", response: { id: `resp_${n}` } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, arguments: "" },
		},
		{
			type: "response.function_call_arguments.delta",
			item_id: item.id,
			output_index: 0,
			delta: args,
		},
		{
			type: "response.function_call_arguments.done",
			item_id: item.id,
			output_index: 0,
			arguments: args,
		},
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: { id: `resp_${n}`, status: "completed", output: [item], usage },
		},
	];
};

const textEvents = (n: number, text: string) => {
	const part = { type: "output_text", text, annotations: [] };
	const item = {
		id: `msg_${n}`,
		type: "message",
		role: "assistant",
		status: "completed",
		content: [part],
	};
	return [
		{ type: "response.created", response: { id: `resp_${n}` } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, status: "in_progress", content: [] },
		},
		{
			type: "response.content_part.added",
			item_id: item.id,
			output_index: 0,
			content_index: 0,
			part: { ...part, text: "" },
		},
		{
			type: "response.output_text.delta",
			item_id: item.id,
			output_index: 0,
			content_index: 0,
			delta: text,
		},
		{
			type: "response.output_text.done",
			item_id: item.id,
			output_index: 0,
			content_index: 0,
			text,
		},
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: { id: `resp_${n}`, status: "completed", output: [item], usage },
		},
	];
};

const mock = createServer((request, response) => {
	const chunks: Buffer[] = [];
	request.on("data", (chunk: Buffer) => chunks.push(chunk));
	request.on("end", () => {
		if (request.method !== "POST" || request.url !== "/v1/responses") {
			response.writeHead(404).end("not found");
			return;
		}
		const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (!isObject(body) || !Array.isArray(body["input"])) {
			response.writeHead(400).end("bad body");
			return;
		}
		modelRequests.push({ phase, body });
		const last: unknown = body["input"].at(-1);
		// A turn's first request ends with the user message: call the tool.
		// The request after a tool output gets a plain answer.
		const events =
			isObject(last) && last["type"] === "function_call_output"
				? textEvents(modelRequests.length, "Probe done.")
				: toolCallEvents(modelRequests.length);
		response.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
		});
		for (const event of events)
			response.write(
				`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
			);
		response.end();
	});
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const address = mock.address();
if (!address || typeof address === "string")
	throw new Error("mock bind failed");

await writeFile(
	join(codexHome, "config.toml"),
	`model = "${model}"
model_provider = "mock_provider"
approval_policy = "never"
sandbox_mode = "read-only"

[model_providers.mock_provider]
name = "Mock provider"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
supports_websockets = false
`,
	{ mode: 0o600 },
);

const childEnv: NodeJS.ProcessEnv = {
	...Object.fromEntries(
		["PATH", "TMPDIR", "LANG", "LC_ALL"].flatMap((key) =>
			process.env[key] === undefined ? [] : [[key, process.env[key]]],
		),
	),
	HOME: root,
	USER: "test",
	LOGNAME: "test",
	CODEX_HOME: codexHome,
};

// ── JSON-RPC over stdio ─────────────────────────────────────────────────────
function startAppServer() {
	const child = spawn(binary, ["app-server", "--listen", "stdio://"], {
		cwd: workspace,
		env: childEnv,
		stdio: ["pipe", "pipe", "pipe"],
	});
	const incoming: Json[] = [];
	const outgoing: Json[] = [];
	const pending = new Map<number, (message: Json) => void>();
	const waiters: {
		match: (message: Json) => boolean;
		resolve: (message: Json) => void;
	}[] = [];
	let nextId = 1;
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderr = (stderr + chunk.toString("utf8")).slice(-4000);
	});
	const send = (message: Json) => {
		outgoing.push(message);
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	};
	createInterface({ input: child.stdout }).on("line", (line) => {
		const message: unknown = JSON.parse(line);
		if (!isObject(message)) return;
		incoming.push(message);
		const id = message["id"];
		if (typeof id === "number" && !("method" in message)) {
			pending.get(id)?.(message);
			pending.delete(id);
			return;
		}
		if (message["method"] === "item/tool/call" && id !== undefined)
			send({
				id,
				result: {
					contentItems: [
						{ type: "inputText", text: PROBE_TEXT },
						{ type: "inputImage", imageUrl: png.dataUrl },
					],
					success: true,
				},
			});
		else if (id !== undefined)
			send({
				id,
				error: { code: -32601, message: "probe does not handle this request" },
			});
		for (const waiter of [...waiters])
			if (waiter.match(message)) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve(message);
			}
	});
	return {
		incoming,
		outgoing,
		stderr: () => stderr,
		request: (method: string, params: Json) =>
			new Promise<Json>((resolve) => {
				const id = nextId++;
				pending.set(id, resolve);
				send({ id, method, params });
			}),
		notify: (method: string) => send({ method }),
		waitFor: (match: (message: Json) => boolean, timeoutMs: number) =>
			new Promise<Json | undefined>((resolve) => {
				const timer = setTimeout(() => resolve(undefined), timeoutMs);
				waiters.push({
					match,
					resolve: (message) => {
						clearTimeout(timer);
						resolve(message);
					},
				});
			}),
		close: async () => {
			child.stdin.end();
			child.kill("SIGTERM");
			if (child.exitCode === null) await once(child, "exit");
		},
	};
}

type AppServer = ReturnType<typeof startAppServer>;

async function handshake(server: AppServer) {
	await server.request("initialize", {
		clientInfo: { name: "conduit-html-probe", version: "0.0.0", title: null },
		capabilities: { experimentalApi: true },
	});
	server.notify("initialized");
}

const methodOf = (message: Json) => message["method"];
const paramsOf = (message: Json): Json =>
	isObject(message["params"]) ? message["params"] : {};

/** Run one turn that asks for the tool, then report what each side saw. */
async function probeTurn(server: AppServer, threadId: string, label: string) {
	phase = label;
	const firstRequest = modelRequests.length;
	const turnCompleted = server.waitFor(
		(m) => methodOf(m) === "turn/completed",
		60_000,
	);
	const turn = await server.request("turn/start", {
		threadId,
		input: [
			{
				type: "text",
				text: `Call ${TOOL_NAME} once, then say done.`,
				text_elements: [],
			},
		],
		model,
		effort: "medium",
		cwd: workspace,
	});
	const completed = await turnCompleted;
	const requests = modelRequests.slice(firstRequest);
	const toolCall = server.incoming.find(
		(m) => methodOf(m) === "item/tool/call",
	);
	const toolItem = server.incoming
		.filter((m) => methodOf(m) === "item/completed")
		.map((m) => paramsOf(m)["item"])
		.find((item) => isObject(item) && item["type"] === "dynamicToolCall");
	const outputs = requests.flatMap((r) =>
		(r.body["input"] as unknown[]).filter(
			(item) => isObject(item) && item["type"] === "function_call_output",
		),
	);
	const lastOutput = outputs.at(-1);
	const outputTexts = !isObject(lastOutput)
		? []
		: typeof lastOutput["output"] === "string"
			? [lastOutput["output"]]
			: Array.isArray(lastOutput["output"])
				? lastOutput["output"].flatMap((part) =>
						isObject(part) && typeof part["text"] === "string"
							? [part["text"]]
							: [],
					)
				: [];
	const echoText =
		isObject(toolItem) && Array.isArray(toolItem["contentItems"])
			? toolItem["contentItems"].find(
					(c) => isObject(c) && c["type"] === "inputText",
				)
			: undefined;
	return {
		turnStartResponse: turn,
		turnCompleted: completed,
		modelRequests: requests.map((r) => ({
			toolNames: Array.isArray(r.body["tools"])
				? r.body["tools"].map((t) =>
						isObject(t) ? (t["name"] ?? t["type"]) : t,
					)
				: r.body["tools"],
			probeToolDeclared: JSON.stringify(r.body["tools"] ?? null).includes(
				`"${TOOL_NAME}"`,
			),
			inputTail: (r.body["input"] as unknown[]).slice(-3),
		})),
		toolCallRoutedToClient: toolCall !== undefined,
		toolCallRequest: toolCall,
		dynamicToolCallItem: toolItem,
		echoComparison: compareEcho(
			isObject(echoText) ? echoText["text"] : undefined,
		),
		echoPngFoundAt: findPng(toolItem, png.sha256),
		functionCallOutput: lastOutput,
		modelRequestTextComparison: compareEcho(
			outputTexts.find((t) => t.includes("PROBE-TEXT-BEGIN")),
		),
		modelRequestPngFoundAt: requests.flatMap((r, index) =>
			findPng(r.body, png.sha256).map(
				(path) => `request[${index}]${path.slice(1)}`,
			),
		),
		warnings: server.incoming
			.filter((m) => methodOf(m) === "warning" || methodOf(m) === "error")
			.map(paramsOf),
	};
}

// ── Scenarios ───────────────────────────────────────────────────────────────
const evidence: Json = { codexVersion, model, toolSpec, pngSha256: png.sha256 };
try {
	const start = async (label: string, extra: Json) => {
		const server = startAppServer();
		await handshake(server);
		const started = await server.request("thread/start", {
			cwd: workspace,
			model,
			...extra,
		});
		const thread = isObject(started["result"])
			? started["result"]["thread"]
			: undefined;
		if (!isObject(thread) || typeof thread["id"] !== "string")
			throw new Error(
				`thread/start failed: ${JSON.stringify(started).slice(0, 500)}`,
			);
		const threadId = thread["id"];
		evidence[label] = {
			...(await probeTurn(server, threadId, label)),
			stderr: server.stderr(),
		};
		await server.close();
		return threadId;
	};
	// Resume continues the same thread; fork (excludeTurns, as the adapter calls it)
	// returns a new one. Either way the probe turn runs on the returned thread.
	const reopen = async (
		label: string,
		method: "thread/resume" | "thread/fork",
		sourceThreadId: string,
		extra: Json = {},
	) => {
		const params = {
			threadId: sourceThreadId,
			cwd: workspace,
			model,
			...(method === "thread/fork" && { excludeTurns: true }),
			...extra,
		};
		const server = startAppServer();
		await handshake(server);
		const reply = await server.request(method, params);
		const thread = isObject(reply["result"])
			? reply["result"]["thread"]
			: undefined;
		const threadId =
			isObject(thread) && typeof thread["id"] === "string"
				? thread["id"]
				: undefined;
		evidence[label] = {
			method,
			params,
			accepted: reply["error"] === undefined,
			error: reply["error"] ?? null,
			threadId: threadId ?? null,
			...(threadId === undefined
				? {}
				: await probeTurn(server, threadId, label)),
			stderr: server.stderr(),
		};
		await server.close();
	};
	const tools = { dynamicTools: [toolSpec] };
	const threadId = await start("start", tools);
	await reopen("resumeWithoutTools", "thread/resume", threadId);
	await reopen("resumeWithTools", "thread/resume", threadId, tools);
	await reopen("forkWithoutTools", "thread/fork", threadId);
	const bareThreadId = await start("startWithoutTools", {});
	await reopen("resumeAddsTools", "thread/resume", bareThreadId, tools);
	await reopen("forkAddsTools", "thread/fork", bareThreadId, tools);
} finally {
	mock.close();
	const path = await writeEvidence("codex.json", evidence);
	console.log(path);
	const summary = (key: string) => {
		const run = evidence[key];
		if (!isObject(run)) return run;
		return {
			error: run["error"],
			toolCallRoutedToClient: run["toolCallRoutedToClient"],
			echoIdentical: isObject(run["echoComparison"])
				? run["echoComparison"]["identical"]
				: undefined,
			modelTextIdentical: isObject(run["modelRequestTextComparison"])
				? run["modelRequestTextComparison"]["identical"]
				: undefined,
			modelPng: run["modelRequestPngFoundAt"],
			declared: Array.isArray(run["modelRequests"])
				? run["modelRequests"].map((r) =>
						isObject(r) ? r["probeToolDeclared"] : r,
					)
				: undefined,
		};
	};
	console.log(
		JSON.stringify(
			Object.fromEntries(
				[
					"start",
					"resumeWithoutTools",
					"resumeWithTools",
					"forkWithoutTools",
					"startWithoutTools",
					"resumeAddsTools",
					"forkAddsTools",
				].map((key) => [key, summary(key)]),
			),
		),
	);
}
process.exit(0);
