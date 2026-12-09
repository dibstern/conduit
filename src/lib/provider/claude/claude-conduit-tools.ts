import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { PageToolReply } from "../../contracts/page.js";
import { PAGE_PROVIDER_TIMEOUT_MS } from "../../contracts/page-constants.js";
import { isRecord } from "../../utils.js";
import type { ConduitTool } from "../conduit-tools.js";
import { CONDUIT_MCP_SERVER, CONDUIT_TOOL_PREFIX } from "./types.js";

/** A tool's declared schema as the zod shape the SDK takes; zod drops an enum's description, so each is put back. */
const zodShape = (schema: ConduitTool["inputSchema"]) => {
	// The declaration is readonly; zod's JSONSchema type has mutable arrays.
	const { shape } = z.fromJSONSchema(
		schema as unknown as z.core.JSONSchema.JSONSchema,
	) as z.ZodObject;
	return Object.fromEntries(
		Object.entries(schema.properties).map(([key, { description }]) => [
			key,
			(shape[key] as z.ZodType).describe(description),
		]),
	);
};

/**
 * conduit's tools as Claude sees them: one in-process MCP server, the
 * allow-list naming its tools, and the system prompt lines about them.
 */
export const claudeConduitTools = (
	tools: readonly ConduitTool[],
	call: (
		tool: ConduitTool,
		args: unknown,
		toolUseId: string | undefined,
	) => Promise<PageToolReply>,
) => ({
	allowedTools: tools.map((t) => `${CONDUIT_TOOL_PREFIX}${t.name}`),
	prompt: tools.flatMap((t) =>
		t.prompt ? [t.prompt((name) => `${CONDUIT_TOOL_PREFIX}${name}`)] : [],
	),
	server: createSdkMcpServer({
		name: CONDUIT_MCP_SERVER,
		// Outlasts the daemon's page call deadline and the runner bridge.
		timeout: PAGE_PROVIDER_TIMEOUT_MS,
		tools: tools.map((t) =>
			tool(
				t.name,
				t.description,
				zodShape(t.inputSchema),
				async (args, extra) => {
					const meta = isRecord(extra) ? extra["_meta"] : undefined;
					const toolUseId = isRecord(meta)
						? meta["claudecode/toolUseId"]
						: undefined;
					const reply = await call(
						t,
						args,
						typeof toolUseId === "string" ? toolUseId : undefined,
					);
					return reply.ok
						? { content: [...reply.content] }
						: {
								content: [{ type: "text" as const, text: reply.error }],
								isError: true,
							};
				},
				// They change no files, so plan mode keeps them.
				{ annotations: { readOnlyHint: true } },
			),
		),
	}),
});
