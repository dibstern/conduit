import { resolve } from "node:path";
import { z } from "zod";
import type { PageToolName } from "../contracts/page.js";
import { PAGE_PROVIDER_TIMEOUT_MS } from "../contracts/page-constants.js";
import { WorkspaceMoveError } from "../contracts/session-workspace.js";
import { WsRpcError } from "../contracts/ws-rpc.js";
import { sendRpcRequest } from "../daemon/daemon-rpc-client.js";
import {
	HTML_PREVIEW_DESCRIPTION,
	HTML_PREVIEW_INPUT_SCHEMA,
	HTML_RENDER_DESCRIPTION,
	HTML_RENDER_INPUT_SCHEMA,
} from "../page-tool/page-tool-declarations.js";

/** A page tool's arguments as zod, from the JSON Schema every provider declares. */
const pageToolArgs = (schema: {
	readonly properties: Record<string, { readonly description: string }>;
	readonly required: readonly string[];
}) =>
	Object.fromEntries(
		Object.entries(schema.properties).map(([name, property]) => {
			// zod only reads the schema; its type wants mutable arrays where the declarations are const.
			const arg = z
				.fromJSONSchema(property as Parameters<typeof z.fromJSONSchema>[0])
				.describe(property.description);
			return [name, schema.required.includes(name) ? arg : arg.optional()];
		}),
	);

/** Loaded only by OpenCode servers spawned by Conduit. */
export default async function ConduitWorktreePlugin() {
	const socketPath = process.env["CONDUIT_DAEMON_SOCKET"];
	const instanceId = process.env["CONDUIT_OPENCODE_INSTANCE_ID"];
	/**
	 * The daemon answers for the Conduit session bound to the call's OpenCode session. The
	 * object result with file attachments is @opencode-ai/plugin 1.19.5's ToolResult: OpenCode
	 * sends the text as the tool message and the PNGs after it, in a user message.
	 */
	const pageTool = (
		toolName: PageToolName,
		description: string,
		schema: Parameters<typeof pageToolArgs>[0],
	) => ({
		description,
		args: pageToolArgs(schema),
		async execute(
			args: Record<string, unknown>,
			context: { sessionID: string; abort: AbortSignal },
		) {
			const render = toolName === "html_render";
			const reply =
				socketPath && instanceId
					? await sendRpcRequest(
							socketPath,
							{
								_tag: "OpenCodePageTool",
								instanceId,
								providerSessionId: context.sessionID,
								toolName,
								arguments: args,
							},
							{
								requestTimeoutMs: PAGE_PROVIDER_TIMEOUT_MS,
								signal: context.abort,
							},
						).catch((error: unknown) => ({
							ok: false as const,
							error:
								error instanceof WsRpcError
									? error.message
									: `Conduit lost its connection while ${render ? "publishing" : "previewing"} this page. Call ${toolName} again${render ? " with the same page; a page already published shows once" : ""}.`,
						}))
					: {
							ok: false as const,
							error: `Conduit's daemon connection is not configured, so the page was not ${render ? "published" : "previewed"}.`,
						};
			// OpenCode reports a thrown tool error to the agent as the call's failed result.
			if (!reply.ok) throw new Error(reply.error);
			return {
				output: reply.content
					.flatMap((content) => (content.type === "text" ? [content.text] : []))
					.join("\n"),
				attachments: reply.content.flatMap((content, index) =>
					content.type === "image"
						? [
								{
									type: "file" as const,
									mime: content.mimeType,
									url: `data:${content.mimeType};base64,${content.data}`,
									filename: `screenshot-${index}.png`,
								},
							]
						: [],
				),
			};
		},
	});
	return {
		// 8.7: every shell OpenCode runs carries its session's native id, so the PortWatcher can
		// resolve a server started there through this instance's binding.
		"shell.env": async (
			input: { sessionID: string },
			output: { env: Record<string, string> },
		) => {
			output.env["CONDUIT_OPENCODE_SESSION_ID"] = input.sessionID;
		},
		tool: {
			html_preview: pageTool(
				"html_preview",
				HTML_PREVIEW_DESCRIPTION,
				HTML_PREVIEW_INPUT_SCHEMA,
			),
			html_render: pageTool(
				"html_render",
				HTML_RENDER_DESCRIPTION,
				HTML_RENDER_INPUT_SCHEMA,
			),
			conduit_use_worktree: {
				description:
					"Declare that this Conduit session works in an existing git worktree of its project repository.",
				args: {
					path: z.string().min(1).describe("Path to the existing git worktree"),
				},
				async execute(
					{ path }: { path: string },
					context: { sessionID: string; directory: string },
				): Promise<string> {
					if (!socketPath || !instanceId)
						return "Workspace move refused: the Conduit daemon connection is not configured.";
					try {
						const { directory } = await sendRpcRequest(socketPath, {
							_tag: "OpenCodeUseWorktree",
							instanceId,
							providerSessionId: context.sessionID,
							path: resolve(context.directory, path),
						});
						return `Session workspace moved to ${directory}.`;
					} catch (error) {
						if (error instanceof WorkspaceMoveError) {
							switch (error.reason) {
								case "missing":
									return "Workspace move refused: the path does not exist.";
								case "not-a-worktree":
									return "Workspace move refused: the path is not a git worktree.";
								case "other-repository":
									return "Workspace move refused: the worktree belongs to another repository.";
								case "unsupported-provider":
									return "Workspace move refused: this provider does not support declared worktree moves.";
							}
						}
						return `Workspace move refused: ${error instanceof Error ? error.message : String(error)}`;
					}
				},
			},
		},
	};
}
