/**
 * Shared fixture for the html-pages provider probes (conduit-test-1h0n3.2).
 * Throwaway; not wired into CI. Each probe hands its model a stub tool whose
 * result is PROBE_TEXT plus codeword.png, then records what came back.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const repo = resolve(here, "../../..");
export const evidenceDir = join(
	repo,
	"docs/plans/2026-11-24-html-pages-provider-probe",
);
export const pngPath = join(here, "codeword.png");
/** Drawn into codeword.png only. It never appears in a prompt or in PROBE_TEXT. */
export const CODE_WORD = "QUOKKA-7391";
export const PAGE_ID = "pg_probe_7f3a2c";
export const TOOL_NAME = "html_probe";
export const TOOL_DESCRIPTION =
	"Render the probe page. Returns the page id as text and a screenshot of the page.";

export const sha256 = (value: string | Uint8Array) =>
	createHash("sha256").update(value).digest("hex");

export const textFacts = (text: string) => ({
	codePoints: [...text].length,
	utf16Units: text.length,
	utf8Bytes: Buffer.byteLength(text),
	sha256: sha256(text),
});

/** About 6,000 code points: ASCII, JSON-hostile, multi-byte, astral, NFD, ZWJ and RTL. */
export const PROBE_TEXT = (() => {
	const lines = [
		`page_id=${PAGE_ID}`,
		'ASCII "double", \'single\', back\\slash, <tag attr="x">&amp;</tag>, {"json": [1, 2]}',
		"Latin: café naïve façade Ångström straße øæ — “curly” ‘quotes’ … ¿¡",
		"CJK and Hangul: 漢字仮名交じり文 カタカナ 한국어 텍스트 中文测试",
		"Astral: 😀 🧪 🚀 🐉 𝔘𝔫𝔦𝔠𝔬𝔡𝔢 𝟘𝟙𝟚 𐍈 🀄 👩‍💻 👨‍👩‍👧 🇦🇺",
		"NFD: é ä ñ क्ष must not be normalised",
		"Invisible: tab\there zero​width word⁠joiner rtl שלום",
	];
	const out = ["PROBE-TEXT-BEGIN"];
	for (let i = 0; [...out.join("\n")].length < 6000; i++)
		out.push(`${String(i).padStart(3, "0")} ${lines[i % lines.length]}`);
	out.push("PROBE-TEXT-END");
	const text = out.join("\n");
	if (text.toUpperCase().includes("QUOKKA"))
		throw new Error("The code word leaked into PROBE_TEXT");
	return text;
})();

export async function loadPng() {
	const bytes = await readFile(pngPath);
	const base64 = bytes.toString("base64");
	return {
		bytes,
		base64,
		dataUrl: `data:image/png;base64,${base64}`,
		sha256: sha256(bytes),
	};
}

/** Compare an echoed string with PROBE_TEXT and say where it first differs. */
export function compareEcho(echo: unknown) {
	if (typeof echo !== "string")
		return { identical: false, echoType: typeof echo };
	const expected = [...PROBE_TEXT];
	const actual = [...echo];
	let firstDiff = -1;
	for (let i = 0; i < Math.max(expected.length, actual.length); i++)
		if (expected[i] !== actual[i]) {
			firstDiff = i;
			break;
		}
	return {
		identical: echo === PROBE_TEXT,
		containsVerbatim: echo.includes(PROBE_TEXT),
		expected: textFacts(PROBE_TEXT),
		actual: textFacts(echo),
		...(firstDiff >= 0 && {
			firstDiffCodePoint: firstDiff,
			expectedAround: expected.slice(firstDiff, firstDiff + 40).join(""),
			actualAround: actual.slice(firstDiff, firstDiff + 40).join(""),
		}),
	};
}

/** Find base64 runs in any string and report whether one decodes to the PNG. */
export function findPng(value: unknown, pngSha: string): string[] {
	const hits: string[] = [];
	const walk = (node: unknown, path: string) => {
		if (typeof node === "string") {
			for (const match of node.matchAll(/[A-Za-z0-9+/]{200,}={0,2}/g))
				if (sha256(Buffer.from(match[0], "base64")) === pngSha) hits.push(path);
		} else if (node instanceof Uint8Array) {
			if (sha256(node) === pngSha) hits.push(path);
		} else if (Array.isArray(node))
			for (const [index, child] of node.entries())
				walk(child, `${path}[${index}]`);
		else if (node && typeof node === "object")
			for (const [key, child] of Object.entries(node))
				walk(child, `${path}.${key}`);
	};
	walk(value, "$");
	return hits;
}

/** Evidence stays readable and local paths stay out: base64 and raw bytes trimmed, PROBE_TEXT tagged, repo and home paths replaced, long strings cut. */
export function trimForEvidence(value: unknown): unknown {
	if (value instanceof Uint8Array)
		return `<bytes ${value.length}, sha256=${sha256(value)}>`;
	if (typeof value === "string") {
		const tagged = value
			.replaceAll(
				PROBE_TEXT,
				`<PROBE_TEXT sha256=${textFacts(PROBE_TEXT).sha256}>`,
			)
			.replaceAll(repo, "<repo>")
			.replaceAll(homedir(), "<home>")
			.replace(
				/[A-Za-z0-9+/]{200,}={0,2}/g,
				(run) =>
					`<base64 ${run.length} chars, decoded sha256=${sha256(Buffer.from(run, "base64"))}>`,
			);
		return tagged.length > 1500
			? `${tagged.slice(0, 1200)}…<cut ${[...tagged].length} code points, sha256=${sha256(value)}>`
			: tagged;
	}
	if (Array.isArray(value)) return value.map(trimForEvidence);
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, child]) => [
				key,
				trimForEvidence(child),
			]),
		);
	return value;
}

export async function writeEvidence(name: string, data: unknown) {
	await mkdir(evidenceDir, { recursive: true });
	const path = join(evidenceDir, name);
	await writeFile(path, `${JSON.stringify(trimForEvidence(data), null, 2)}\n`);
	return path;
}
