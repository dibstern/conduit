import { Effect } from "effect";
import type { PageToolReply } from "../../contracts/page.js";
import type { ConduitTool, ConduitToolCall } from "../conduit-tools.js";
import type { CursorCustomTool, CursorCustomToolResult } from "./sdk-port.js";

// The probe (docs/plans/2026-11-24-html-pages-provider-probe.md) found a custom
// tool's image reaches Cursor's model, so the shared descriptions, which promise
// screenshots, hold as written.

const toResult = (reply: PageToolReply): CursorCustomToolResult =>
	reply.ok
		? { content: reply.content }
		: { content: [{ type: "text", text: reply.error }], isError: true };

/**
 * conduit's tools for one turn, answered by the daemon under the turn's Run.
 * The SDK calls them as Promises, so each call joins the turn's scope through
 * `enqueue`; stopping the turn answers at once.
 */
export function cursorConduitTools(
	tools: readonly ConduitTool[],
	runId: string | undefined,
	signal: AbortSignal,
	enqueue: (work: Effect.Effect<void>) => void,
	callConduitTool: (
		call: ConduitToolCall,
	) => Effect.Effect<PageToolReply, unknown>,
): Record<string, CursorCustomTool> {
	return Object.fromEntries(
		tools.map((tool): [string, CursorCustomTool] => {
			const stopped = toResult({ ok: false, error: tool.stopped });
			return [
				tool.name,
				{
					description: tool.description,
					inputSchema: tool.inputSchema,
					execute(args) {
						if (signal.aborted) return Promise.resolve(stopped);
						return new Promise((resolve) => {
							// The SDK's cancel/close do not stop custom tool callbacks.
							const onAbort = () => resolve(stopped);
							signal.addEventListener("abort", onAbort, { once: true });
							enqueue(
								callConduitTool({
									toolName: tool.name,
									arguments: args,
									runId,
								}).pipe(
									Effect.orElseSucceed(
										(): PageToolReply => ({ ok: false, error: tool.lost }),
									),
									Effect.flatMap((reply) =>
										Effect.sync(() => resolve(toResult(reply))),
									),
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
				},
			];
		}),
	);
}
