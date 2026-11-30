/**
 * OpenCode plugin for the html-pages probe; opencode-probe.ts loads it by file URL.
 * The result uses @opencode-ai/plugin@1.19.5's ToolResult object form:
 * { title?, output, metadata?, attachments?: { type: "file", mime, url, filename? }[] }.
 */
import { z } from "zod";
import {
	loadPng,
	PAGE_ID,
	PROBE_TEXT,
	TOOL_DESCRIPTION,
	TOOL_NAME,
} from "./fixture.js";

export default async function HtmlProbePlugin() {
	const png = await loadPng();
	return {
		tool: {
			[TOOL_NAME]: {
				description: TOOL_DESCRIPTION,
				args: { reason: z.string().describe("Why the page is rendered") },
				async execute() {
					return {
						title: "html probe",
						output: PROBE_TEXT,
						metadata: { pageId: PAGE_ID },
						attachments: [
							{
								type: "file" as const,
								mime: "image/png",
								url: png.dataUrl,
								filename: "codeword.png",
							},
						],
					};
				},
			},
		},
	};
}
