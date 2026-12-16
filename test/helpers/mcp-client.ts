import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

/** One exchange with conduit's /mcp route, kept as test evidence. */
export interface McpExchange {
	readonly call: string;
	readonly request: unknown;
	readonly reply: unknown;
}

/**
 * An MCP SDK client on conduit's /mcp route, authenticated with a bearer
 * token. Every tool call and its reply is appended to `exchanges`.
 */
export async function connectMcp(
	baseUrl: string,
	token: string,
	exchanges: McpExchange[] = [],
) {
	const client = new Client({ name: "conduit-test", version: "0.0.0" });
	await client.connect(
		// The SDK's sessionId getter returns string | undefined, which its own
		// Transport interface rejects under exactOptionalPropertyTypes.
		new StreamableHTTPClientTransport(new URL("/mcp", baseUrl), {
			requestInit: { headers: { Authorization: `Bearer ${token}` } },
		}) as Transport,
	);
	return {
		exchanges,
		async listTools() {
			const reply = await client.listTools();
			exchanges.push({ call: "tools/list", request: {}, reply });
			return reply;
		},
		async callTool(name: string, args: Record<string, unknown> = {}) {
			const reply = await client.callTool({ name, arguments: args });
			exchanges.push({
				call: "tools/call",
				request: { name, arguments: args },
				reply,
			});
			return reply;
		},
		close: () => client.close(),
	};
}

/**
 * A raw JSON-RPC POST to /mcp, for the refusals an SDK client cannot make:
 * no token, a wrong token, or a browser Origin.
 */
export async function postMcp(
	baseUrl: string,
	headers: Record<string, string>,
	exchanges: McpExchange[] = [],
) {
	const request = {
		headers,
		body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
	};
	const response = await fetch(new URL("/mcp", baseUrl), {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...headers,
		},
		body: JSON.stringify(request.body),
	});
	const reply = { status: response.status, body: await response.text() };
	exchanges.push({ call: "POST /mcp", request, reply });
	return reply;
}
