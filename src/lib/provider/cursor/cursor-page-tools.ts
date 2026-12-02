import { Effect } from "effect";
import type { PageToolName, PageToolReply } from "../../contracts/page.js";
import {
	HTML_PREVIEW_DESCRIPTION,
	HTML_PREVIEW_INPUT_SCHEMA,
	HTML_RENDER_DESCRIPTION,
	HTML_RENDER_INPUT_SCHEMA,
} from "../../page-tool/page-tool-declarations.js";
import type { ConduitToolCall } from "../runner/runner-protocol.js";
import type {
	CursorCustomTool,
	CursorCustomToolResult,
	CursorJsonValue,
} from "./sdk-port.js";

// The probe (docs/plans/2026-11-24-html-pages-provider-probe.md) found a custom
// tool's image reaches Cursor's model, so the shared descriptions, which promise
// screenshots, hold as written.

export const CURSOR_PAGE_TOOL_NAMES = [
	"html_render",
	"html_preview",
] as const satisfies readonly PageToolName[];

const failed = (text: string): CursorCustomToolResult => ({
	content: [{ type: "text", text }],
	isError: true,
});

/**
 * conduit's page tools for one turn, answered by the daemon under the turn's
 * Run. The SDK calls them as Promises, so each call joins the turn's scope
 * through `enqueue`; stopping the turn answers at once.
 */
export function cursorPageTools(
	runId: string | undefined,
	signal: AbortSignal,
	enqueue: (work: Effect.Effect<void>) => void,
	callConduitTool: (
		call: ConduitToolCall,
	) => Effect.Effect<PageToolReply, unknown>,
): Record<PageToolName, CursorCustomTool> {
	const tool = (
		toolName: PageToolName,
		description: string,
		inputSchema: Readonly<Record<string, CursorJsonValue>>,
	): CursorCustomTool => {
		const render = toolName === "html_render";
		const verb = render ? "published" : "previewed";
		const stopped = failed(`The Run was stopped, so the page was not ${verb}.`);
		const lost = failed(
			render
				? "Conduit lost its connection while publishing this page. Call html_render again with the same page; a page already published shows once."
				: "Conduit lost its connection while previewing this page. Call html_preview again.",
		);
		return {
			description,
			inputSchema,
			execute(args) {
				if (signal.aborted) return Promise.resolve(stopped);
				// A wake turn has no Run to own the page.
				if (runId === undefined)
					return Promise.resolve(
						failed(`Pages can only be ${verb} during a Run the user started.`),
					);
				return new Promise((resolve) => {
					// The SDK's cancel/close do not stop custom tool callbacks.
					const onAbort = () => resolve(stopped);
					signal.addEventListener("abort", onAbort, { once: true });
					enqueue(
						callConduitTool({ toolName, arguments: args, runId }).pipe(
							Effect.map(
								(reply): CursorCustomToolResult =>
									reply.ok ? { content: reply.content } : failed(reply.error),
							),
							Effect.orElseSucceed(() => lost),
							Effect.flatMap((result) => Effect.sync(() => resolve(result))),
							Effect.ensuring(
								Effect.sync(() => {
									resolve(stopped);
									signal.removeEventListener("abort", onAbort);
								}),
							),
						),
					);
				});
			},
		};
	};
	return {
		html_render: tool(
			"html_render",
			HTML_RENDER_DESCRIPTION,
			HTML_RENDER_INPUT_SCHEMA,
		),
		html_preview: tool(
			"html_preview",
			HTML_PREVIEW_DESCRIPTION,
			HTML_PREVIEW_INPUT_SCHEMA,
		),
	};
}
