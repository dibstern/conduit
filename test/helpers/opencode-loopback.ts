// A real OpenCode against a scripted loopback model, and the wire it served, for recorded
// replays. Free to capture: no model provider is called.
import { createServer } from "node:http";
import { expect } from "vitest";
import type {
	OpenCodeInteraction,
	OpenCodeRecording,
} from "../e2e/fixtures/recorded/types.js";

export interface ChatRequest {
	readonly model: string;
	readonly stream?: boolean;
	readonly messages: readonly { role: string; content: unknown }[];
	readonly tools?: readonly { function: { name: string } }[];
}

/** The assistant turn that calls `name` with `args`. */
export const toolCall = (name: string, args: Record<string, unknown>) => ({
	role: "assistant",
	content: null,
	tool_calls: [
		{
			index: 0,
			id: `call_${name}`,
			type: "function",
			function: { name, arguments: JSON.stringify(args) },
		},
	],
});

/**
 * An OpenAI-compatible model on loopback, as OpenCode's provider "pages": its main model answers
 * each request with `reply`, its title model only ever names the session `title`. Every request
 * lands in `requests`.
 */
export const serveLoopbackModel = async (
	requests: ChatRequest[],
	title: string,
	reply: (request: ChatRequest) => object,
) => {
	const model = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += String(chunk);
		const input = JSON.parse(body) as ChatRequest;
		requests.push(input);
		const delta =
			input.model === "main"
				? reply(input)
				: { role: "assistant", content: title };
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
		/** OpenCode's config, for the instance's OPENCODE_CONFIG_CONTENT. */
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
export const tapOpenCode = async (
	port: number,
	auth: string,
	directory: string,
) => {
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

/**
 * One prompt's turn as conduit read it from OpenCode, its machine paths under `/tmp/<name>`:
 * the startup reads, the session, the prompt, the tapped events and the history after.
 */
export const recordTurn = async (turn: {
	readonly name: string;
	readonly tap: Awaited<ReturnType<typeof tapOpenCode>>;
	readonly root: string;
	readonly directory: string;
	readonly session: { readonly id: string };
	readonly title: string;
	readonly prompt: string;
	readonly messages: unknown;
}) => {
	const { tap, session } = turn;
	const query = `?directory=${encodeURIComponent(turn.directory)}`;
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
		name: turn.name,
		recordedAt: new Date().toISOString(),
		opencodeVersion: ((await tap.read("/global/health")) as { version: string })
			.version,
		interactions: [
			{ kind: "sse", type: "server.connected", properties: {}, delayMs: 0 },
			rest("GET", "/path", await tap.read("/path")),
			rest("GET", "/session", []),
			rest("GET", "/session/status", {}),
			rest("GET", "/permission", []),
			rest("GET", "/question", []),
			rest("GET", "/provider", await tap.read("/provider")),
			rest("GET", "/agent", await tap.read("/agent")),
			rest("POST", "/session", session, { title: turn.title }),
			rest("GET", `/session/${session.id}`, session),
			rest(
				"POST",
				`/session/${session.id}/prompt_async`,
				"",
				{
					parts: [{ type: "text", text: turn.prompt }],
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
			rest("GET", `/session/${session.id}/message`, turn.messages),
			rest("GET", "/session", [session]),
			rest("GET", "/session/status", {}),
		],
	};
	const tmp = `/tmp/${turn.name}`;
	return {
		recording,
		text: JSON.stringify(recording, null, 1)
			.replaceAll(turn.root, tmp)
			.replaceAll(turn.root.slice(1), tmp.slice(1))
			.replaceAll(encodeURIComponent(turn.root), encodeURIComponent(tmp)),
	};
};
