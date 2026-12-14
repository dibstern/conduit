import { expect } from "storybook/test";

/** Centre each group header's glyph on its label's x-height. */
export async function expectSessionGlyphAlignment(root: HTMLElement) {
	await document.fonts.ready;
	const groups = [
		...root.querySelectorAll<HTMLElement>(".session-group-label"),
	];
	const pairs = groups.flatMap((owner) => {
		const glyph = owner.querySelector<HTMLElement>(".session-status-glyph");
		const title = owner.querySelector<HTMLElement>("[data-group-label]");
		return glyph && title ? [{ glyph, title }] : [];
	});
	await expect(pairs.length).toBeGreaterThan(0);

	for (const { glyph, title } of pairs) {
		const text = document
			.createTreeWalker(title, NodeFilter.SHOW_TEXT)
			.nextNode();
		if (!text) throw new TypeError("Glyph label has no text");
		const range = document.createRange();
		range.selectNodeContents(text);
		const firstLine = [...range.getClientRects()].find(
			(rect) => rect.width > 0,
		);
		if (!firstLine)
			throw new TypeError("Glyph label has no visible first line");
		const font = getComputedStyle(title);
		const canvas = document.createElement("canvas").getContext("2d");
		if (!canvas) throw new TypeError("Font metrics are unavailable");
		canvas.font = `${font.fontStyle} ${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
		const xHeight = canvas.measureText("x").actualBoundingBoxAscent;

		const sample = document.createElement("span");
		sample.style.cssText =
			"position:fixed;left:-10000px;top:0;visibility:hidden;white-space:nowrap";
		sample.style.font = font.font;
		const sampleText = document.createTextNode("x");
		const baseline = document.createElement("span");
		baseline.style.cssText =
			"display:inline-block;width:0;height:0;vertical-align:baseline";
		sample.append(sampleText, baseline);
		document.body.append(sample);
		const sampleRange = document.createRange();
		sampleRange.selectNodeContents(sampleText);
		const baselineOffset =
			baseline.getBoundingClientRect().top -
			sampleRange.getBoundingClientRect().top;
		sample.remove();

		const box = glyph.getBoundingClientRect();
		const xCentre = firstLine.top + baselineOffset - xHeight / 2;
		await expect(
			Math.abs(box.top + box.height / 2 - xCentre),
			title.textContent ?? "Glyph alignment",
		).toBeLessThanOrEqual(1);
	}
}
