// A page whose height changes with its width and theme: its tiles go from two
// columns to four at a 450 px media query (a measured width), its two 240 px
// notes share a line only from 524 px (between measured widths), and a note
// shows only when the frame's data-conduit-theme is dark. Every box has a
// fixed height, so fonts never move them. page-publish.test.ts publishes it
// and expects these heights in page.published; the html-pages acceptance
// feature seeds them for its card.

const TILES = ["api 99.98%", "web 99.95%", "jobs 100%", "db 99.99%"];

export const MEASURED_PAGE = {
	title: "Service health",
	html: `<!doctype html><html><head><style>
main{display:flex;flex-direction:column;gap:12px;padding:16px 18px}
h1{margin:0;height:20px;font-size:15px;line-height:20px;font-weight:600;overflow:hidden}
.tiles{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
@media (min-width:450px){.tiles{grid-template-columns:repeat(4,1fr)}}
.tile{box-sizing:border-box;height:56px;padding:18px 12px;border-radius:6px;background:var(--color-bg-alt);font-size:13px;line-height:20px;overflow:hidden}
.notes{display:flex;flex-wrap:wrap;gap:8px}
.note{box-sizing:border-box;width:240px;height:40px;padding:10px 12px;border:1px solid var(--color-border);border-radius:6px;font-size:13px;line-height:18px;overflow:hidden}
.dark{display:none;height:28px;font-size:13px;line-height:28px;color:var(--color-text-muted);overflow:hidden}
:root[data-conduit-theme=dark] .dark{display:block}
</style></head><body><main>
<h1>Service health</h1>
<div class="tiles">${TILES.map((tile) => `<div class="tile">${tile}</div>`).join("")}</div>
<div class="notes"><div class="note">3 deploys today</div><div class="note">No open incidents</div></div>
<div class="dark">Shown in dark mode only</div>
</main></body></html>`,
	/**
	 * 32 px of padding, the 20 px heading and 12 px gaps, plus tiles (120 px in
	 * two rows, 56 px in one) and notes (88 px on two lines, 40 px on one), plus
	 * 40 px for the dark-only note and its gap.
	 */
	heights: [
		{ width: 292, light: 284, dark: 324 },
		{ width: 347, light: 284, dark: 324 },
		{ width: 362, light: 284, dark: 324 },
		{ width: 402, light: 284, dark: 324 },
		{ width: 450, light: 220, dark: 260 },
		{ width: 500, light: 220, dark: 260 },
		{ width: 550, light: 172, dark: 212 },
		{ width: 600, light: 172, dark: 212 },
		{ width: 650, light: 172, dark: 212 },
		{ width: 700, light: 172, dark: 212 },
		{ width: 714, light: 172, dark: 212 },
		{ width: 739, light: 172, dark: 212 },
	],
} as const;
