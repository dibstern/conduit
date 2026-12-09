import { Effect, Schema } from "effect";
import type { PageToolReply } from "../../contracts/page.js";
import {
	CONDUIT_TOOLS,
	type ConduitTool,
	type ConduitToolCall,
	conduitTool,
} from "../conduit-tools.js";
import {
	DynamicToolCallParamsSchema,
	type DynamicToolCallResponseSchema,
} from "./app-server/protocol.js";

/**
 * conduit's tools as `thread/start` declares them. A thread and its forks keep
 * the tools it started with, so a thread started before a tool shipped never has it.
 */
export const codexConduitTools = (tools: readonly ConduitTool[]) =>
	tools.map(({ name, description, inputSchema }) => ({
		type: "function" as const,
		name,
		description,
		inputSchema,
	}));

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
 * Answers an `item/tool/call` for a conduit tool through the daemon; undefined
 * for any other tool. A thread may hold a tool its runner did not declare, so
 * any listed tool is answered. The daemon checks the arguments and Daemon Settings.
 */
export const answerConduitToolCall = (
	params: unknown,
	runId: string | undefined,
	/** The call's turn was stopped or has ended. */
	stopped: boolean,
	callConduitTool: (
		call: ConduitToolCall,
	) => Effect.Effect<PageToolReply, unknown>,
) => {
	const call = Schema.decodeUnknownOption(DynamicToolCallParamsSchema)(params);
	const tool =
		call._tag === "Some"
			? conduitTool(CONDUIT_TOOLS, call.value.tool)
			: undefined;
	if (call._tag === "None" || !tool) return undefined;
	if (stopped) return Effect.succeed(failed(tool.stopped));
	return callConduitTool({
		toolName: tool.name,
		arguments: call.value.arguments,
		runId,
	}).pipe(
		Effect.map(toResponse),
		Effect.orElseSucceed(() => failed(tool.lost)),
	);
};
