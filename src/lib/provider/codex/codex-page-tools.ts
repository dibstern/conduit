import { Effect, Schema } from "effect";
import { PageToolName, type PageToolReply } from "../../contracts/page.js";
import {
	HTML_PREVIEW_DESCRIPTION,
	HTML_PREVIEW_INPUT_SCHEMA,
	HTML_RENDER_DESCRIPTION,
	HTML_RENDER_INPUT_SCHEMA,
} from "../../page-tool/page-tool-declarations.js";
import type { ConduitToolCall } from "../runner/runner-protocol.js";
import {
	DynamicToolCallParamsSchema,
	type DynamicToolCallResponseSchema,
} from "./app-server/protocol.js";

// Declared on thread/start only: a thread and its forks keep the tools it
// started with, so a thread started before a tool shipped never has it.

export const HTML_RENDER_TOOL = {
	type: "function",
	name: "html_render",
	description: HTML_RENDER_DESCRIPTION,
	inputSchema: HTML_RENDER_INPUT_SCHEMA,
} as const;

export const HTML_PREVIEW_TOOL = {
	type: "function",
	name: "html_preview",
	description: HTML_PREVIEW_DESCRIPTION,
	inputSchema: HTML_PREVIEW_INPUT_SCHEMA,
} as const;

const isPageTool = Schema.is(PageToolName);

type Response = typeof DynamicToolCallResponseSchema.Type;

const failed = (text: string): Response => ({
	contentItems: [{ type: "inputText", text }],
	success: false,
});

const toResponse = (reply: PageToolReply): Response =>
	reply.ok
		? {
				contentItems: reply.content.map((content) =>
					content.type === "text"
						? { type: "inputText", text: content.text }
						: {
								type: "inputImage",
								imageUrl: `data:${content.mimeType};base64,${content.data}`,
							},
				),
				success: true,
			}
		: failed(reply.error);

/**
 * Answers an `item/tool/call` for a page tool through the daemon; undefined for
 * any other tool. The daemon checks the arguments and Daemon Settings.
 */
export const answerPageTool = (
	params: unknown,
	runId: string | undefined,
	/** The call's turn was stopped or has ended. */
	stopped: boolean,
	callConduitTool: (
		call: ConduitToolCall,
	) => Effect.Effect<PageToolReply, unknown>,
) => {
	const call = Schema.decodeUnknownOption(DynamicToolCallParamsSchema)(params);
	if (call._tag === "None" || !isPageTool(call.value.tool)) return undefined;
	const toolName = call.value.tool;
	const render = toolName === HTML_RENDER_TOOL.name;
	if (stopped)
		return Effect.succeed(
			failed(
				`The Run was stopped, so the page was not ${render ? "published" : "previewed"}.`,
			),
		);
	// A wake turn has no Run to own the page.
	if (runId === undefined)
		return Effect.succeed(
			failed(
				`Pages can only be ${render ? "published" : "previewed"} during a Run the user started.`,
			),
		);
	return callConduitTool({
		toolName,
		arguments: call.value.arguments,
		runId,
	}).pipe(
		Effect.map(toResponse),
		Effect.orElseSucceed(() =>
			failed(
				render
					? "Conduit lost its connection while publishing this page. Call html_render again with the same page; a page already published shows once."
					: "Conduit lost its connection while previewing this page. Call html_preview again.",
			),
		),
	);
};
