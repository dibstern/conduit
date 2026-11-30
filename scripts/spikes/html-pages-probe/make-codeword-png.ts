/** Renders codeword.png once. Run: node --import tsx scripts/spikes/html-pages-probe/make-codeword-png.ts */
import { writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { CODE_WORD, pngPath, sha256 } from "./fixture.js";

const browser = await chromium.launch();
try {
	const page = await browser.newPage({ viewport: { width: 560, height: 180 } });
	await page.setContent(
		`<body style="margin:0;display:grid;place-items:center;height:180px;background:#fff">
			<div style="font:700 64px/1 Menlo,monospace;color:#000;letter-spacing:4px">${CODE_WORD}</div>
		</body>`,
	);
	const png = await page.screenshot({ type: "png" });
	await writeFile(pngPath, png);
	console.log(
		JSON.stringify({ pngPath, bytes: png.length, sha256: sha256(png) }),
	);
} finally {
	await browser.close();
}
