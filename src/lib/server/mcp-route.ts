// /mcp: stateless Streamable HTTP MCP for agents outside conduit. A bearer token
// is its only credential; it takes no PIN or cookie. The route authenticates
// through MCP Access, builds a token Caller and forwards to Session
// Orchestration, which owns every access rule.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Effect, Option } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { McpAccess } from "../domain/daemon/Services/mcp-access.js";
import {
	type Caller,
	SessionOrchestration,
	type SessionOrchestrationService,
} from "../domain/daemon/Services/session-orchestration.js";
import { orchestrationTools } from "../domain/daemon/Services/session-orchestration-tools.js";
import { getVersion } from "../version.js";

const refuse = (
	status: 401 | 403 | 404 | 405,
	code: string,
	message: string,
	headers: Record<string, string> = {},
) =>
	HttpServerResponse.jsonUnsafe(
		{ error: { code, message } },
		{ status, headers },
	);

const textReply = (value: Record<string, unknown>) => ({
	content: [{ type: "text" as const, text: JSON.stringify(value) }],
	structuredContent: value,
});

/** The call's error: a typed failure, such as UnknownProject, never a 500. */
const errorReply = (text: string) => ({
	isError: true,
	content: [{ type: "text" as const, text }],
});

/** One request's MCP server: its tools forward to Session Orchestration as `caller`. */
const makeServer = (
	orchestration: SessionOrchestrationService,
	caller: Caller,
	run: <A>(effect: Effect.Effect<A>) => Promise<A>,
) => {
	const server = new McpServer({ name: "conduit", version: getVersion() });
	for (const tool of orchestrationTools("token"))
		server.registerTool(
			tool.name,
			{
				title: tool.title,
				description: tool.description,
				inputSchema: tool.shape,
				annotations: { readOnlyHint: tool.readOnly },
			},
			(args) =>
				run(
					Effect.match(tool.call(orchestration, caller, args), {
						onFailure: errorReply,
						onSuccess: textReply,
					}),
				),
		);
	return server;
};

export const mcpHandler = Effect.gen(function* () {
	const request = yield* HttpServerRequest.HttpServerRequest;
	// Browsers send Origin on every POST, so no page can spend a token, same-origin included.
	if (request.headers["origin"] !== undefined)
		return refuse(403, "FORBIDDEN_ORIGIN", "MCP is not served to browsers");
	const access = yield* Effect.serviceOption(McpAccess);
	const orchestration = yield* Effect.serviceOption(SessionOrchestration);
	if (Option.isNone(access) || Option.isNone(orchestration))
		return refuse(404, "NOT_FOUND", "MCP is not served here");
	const secret = /^Bearer (\S+)$/i.exec(
		request.headers["authorization"] ?? "",
	)?.[1];
	const token =
		secret === undefined
			? Option.none()
			: yield* access.value.authenticate(secret);
	if (Option.isNone(token))
		return refuse(401, "UNAUTHORIZED", "A valid MCP token is required", {
			"www-authenticate": "Bearer",
		});
	// Stateless: no standalone SSE stream (GET) and no session to end (DELETE).
	if (request.method !== "POST")
		return refuse(405, "METHOD_NOT_ALLOWED", "MCP takes POST only", {
			allow: "POST",
		});
	const { name, access: tokenAccess, ceiling } = token.value;
	const context = yield* Effect.context<never>();
	const server = makeServer(
		orchestration.value,
		{ kind: "token", tokenId: name, access: tokenAccess, ceiling },
		(effect) => Effect.runPromiseWith(context)(effect),
	);
	return yield* Effect.acquireUseRelease(
		Effect.promise(async () => {
			// No sessionIdGenerator: the transport is stateless.
			const transport = new WebStandardStreamableHTTPServerTransport({
				enableJsonResponse: true,
			});
			await server.connect(transport);
			return transport;
		}),
		(transport) =>
			HttpServerRequest.toWeb(request).pipe(
				Effect.flatMap((webRequest) =>
					Effect.promise(() => transport.handleRequest(webRequest)),
				),
				// A JSON reply is whole in memory once handleRequest resolves, so it
				// outlives the server's close.
				Effect.map(HttpServerResponse.fromWeb),
			),
		() => Effect.promise(() => server.close()),
	);
});
