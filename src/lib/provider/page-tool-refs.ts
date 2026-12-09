import { Option, Schema } from "effect";
import type { ToolRefs } from "../contracts/browser.js";
import { PageId, PreviewId } from "../contracts/page.js";

const decodePageReply = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ pageId: PageId })),
);
const decodePreviewReply = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ previewId: PreviewId })),
);

/**
 * The page or preview a successful html tool's result names, parsed once, at
 * entry, onto its completed event. Every adapter's translator calls this.
 */
export function pageToolRefs(
	toolName: string,
	output: unknown,
): { readonly refs?: ToolRefs } {
	const refs: Option.Option<ToolRefs> =
		toolName === "html_render"
			? Option.map(decodePageReply(output), ({ pageId }) => ({
					_tag: "page",
					pageId,
				}))
			: toolName === "html_preview"
				? Option.map(decodePreviewReply(output), ({ previewId }) => ({
						_tag: "preview",
						previewId,
					}))
				: Option.none();
	return Option.match(refs, {
		onNone: () => ({}),
		onSome: (r) => ({ refs: r }),
	});
}
