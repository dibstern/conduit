// Renders markdown to sanitized HTML using marked + DOMPurify (npm packages).
// highlight.js and diagrams are handled post-render by components.

import DOMPurify from "dompurify";
import { Marked, marked, Renderer } from "marked";

// Configure marked: GFM enabled, no automatic line breaks.
// Custom table renderer wraps tables in a scroll container with shadow
// affordance divs so that wide tables scroll instead of overflowing.
marked.use({
	gfm: true,
	breaks: false,
	renderer: {
		// GFM task-list checkboxes are disabled state indicators with no label
		// element of their own; name them after the state they report.
		checkbox({ checked }) {
			return `<input type="checkbox" disabled${checked ? " checked" : ""} aria-label="${checked ? "Completed" : "Not completed"}">`;
		},
		table(token) {
			const tableHtml = Renderer.prototype.table.call(this, token);
			return (
				'<div class="table-scroll-container">' +
				'<div class="table-scroll">' +
				tableHtml +
				"</div>" +
				'<div class="table-shadow table-shadow-left"></div>' +
				'<div class="table-shadow table-shadow-right"></div>' +
				"</div>"
			);
		},
	},
});

/**
 * Render markdown text to sanitized HTML.
 * Uses marked for parsing and DOMPurify for XSS prevention.
 */
export function renderMarkdown(text: string): string {
	const html = marked.parse(text, { async: false }) as string;
	return DOMPurify.sanitize(html);
}

/** Questions are written as plain text as often as markdown: a line break stays
 *  one, and a tag such as `<session>` is text rather than HTML. */
const questionMarked = new Marked({
	gfm: true,
	breaks: true,
	// undefined finds no token; false would fall back to marked's own rule.
	tokenizer: { html: () => undefined, tag: () => undefined },
	renderer: {
		// Following a link in place would leave the question unanswered.
		link(token) {
			return Renderer.prototype.link
				.call(this, token)
				.replace(/^<a /, '<a target="_blank" rel="noopener noreferrer" ');
		},
	},
});

/** Render an agent's question to sanitized HTML. */
export function renderQuestion(text: string): string {
	const html = questionMarked.parse(text, { async: false });
	return DOMPurify.sanitize(html, { ADD_ATTR: ["target"] }).trim();
}
