import { describe, expect, it } from "vitest";
import {
	preRenderHistoryMessages,
	renderMarkdownServer,
} from "../../../src/lib/session/markdown-renderer.js";
import type { HistoryMessage } from "../../../src/lib/shared-types.js";

describe("Server-side markdown rendering", () => {
	it("should render basic markdown to HTML", () => {
		const result = renderMarkdownServer("**bold** text");
		expect(result).toContain("<strong>bold</strong>");
		expect(result).toContain("text");
	});

	it("should sanitize dangerous HTML", () => {
		const result = renderMarkdownServer('<script>alert("xss")</script>');
		expect(result).not.toContain("<script>");
	});

	it("should handle code blocks", () => {
		const result = renderMarkdownServer("```js\nconst x = 1;\n```");
		expect(result).toContain("<code");
		expect(result).toContain("const x = 1;");
	});

	it("should handle empty string", () => {
		const result = renderMarkdownServer("");
		expect(result).toBe("");
	});
});

describe("preRenderHistoryMessages", () => {
	it("should add renderedHtml to assistant text parts", () => {
		const messages: HistoryMessage[] = [
			{
				id: "m1",
				role: "user",
				parts: [{ id: "p1", type: "text", text: "hello" }],
			},
			{
				id: "m2",
				role: "assistant",
				parts: [
					{ id: "p2", type: "text", text: "**bold**" },
					{ id: "p3", type: "tool", text: "ignored" },
				],
			},
		];

		preRenderHistoryMessages(messages);

		// User message parts: no renderedHtml
		expect(messages[0]?.parts?.[0]?.renderedHtml).toBeUndefined();
		// Assistant text part: has renderedHtml
		expect(messages[1]?.parts?.[0]?.renderedHtml).toContain(
			"<strong>bold</strong>",
		);
		// Assistant tool part: no renderedHtml
		expect(messages[1]?.parts?.[1]?.renderedHtml).toBeUndefined();
	});

	it("should skip parts with no text", () => {
		const messages: HistoryMessage[] = [
			{
				id: "m1",
				role: "assistant",
				parts: [{ id: "p1", type: "text" }],
			},
		];

		preRenderHistoryMessages(messages);
		expect(messages[0]?.parts?.[0]?.renderedHtml).toBeUndefined();
	});
});
