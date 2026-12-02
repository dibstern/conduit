// Finding where to inject, past comments, raw text and templates, is adapted from t3code's
// packages/shared/src/htmlRender.ts (MIT License, Copyright (c) 2026 T3 Tools Inc.).

import { readFileSync } from "node:fs";
import { PAGE_SIZE_CHANGED_METHOD } from "../contracts/page.js";

// Read beside this module, so copy:assets ships these files under dist/src/lib/frontend.
const frontendFile = (path: string) =>
	readFileSync(new URL(`../frontend/${path}`, import.meta.url));

// Posts the document height whenever it changes, so the parent can size the frame.
const BRIDGE_SCRIPT = `(function(){if(window.parent===window)return;var h,o,z=function(){var r=document.documentElement,v=Math.ceil(r.scrollHeight>r.clientHeight?r.scrollHeight:r.getBoundingClientRect().height);if(v===h)return;h=v;window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(PAGE_SIZE_CHANGED_METHOD)},params:{height:v}},"*");};if(window.ResizeObserver){o=new ResizeObserver(z);o.observe(document.documentElement);}document.addEventListener("DOMContentLoaded",function(){if(o&&document.body)o.observe(document.body);z();});window.addEventListener("load",z);})();`;

const BASE_CSS =
	"html{background:var(--color-bg);color:var(--color-text);font-family:var(--font-sans)}body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono)}";

function declarations(css: string, block: RegExp): string {
	const bodies = [...css.matchAll(block)].map((match) => match[1] ?? "");
	if (bodies.length === 0) throw new Error(`style.css has no ${block} block`);
	return bodies.join(";");
}

/** Both themes' tokens, the latin Geist faces as data URLs, and the bridge: the same for every page. */
function sharedHead(): string {
	const css = frontendFile("style.css")
		.toString()
		.replace(/\/\*[\s\S]*?\*\//g, "");
	const dark = declarations(
		css,
		/(?:^|\n)(?::root|@theme(?:\s+static)?)\s*\{([^}]*)\}/g,
	);
	const light = declarations(css, /:root\.light-theme\s*\{([^}]*)\}/g);
	const faces = (
		frontendFile("fonts.css")
			.toString()
			.match(
				/@font-face\s*\{[^}]*\/geist(?:-mono)?-latin-wght-normal\.woff2[^}]*\}/g,
			) ?? []
	).map((face) =>
		face.replace(
			/url\(\.\/([^)]+)\)/,
			(_, path: string) =>
				`url(data:font/woff2;base64,${frontendFile(path).toString("base64")})`,
		),
	);
	if (faces.length !== 2)
		throw new Error("fonts.css has no latin Geist and Geist Mono faces");
	const style = `${faces.join("")}:root{${dark}}@media (prefers-color-scheme: light){:root{${light}}}${BASE_CSS}`;
	return `<style>${style.replace(/\s+/g, " ")}</style><script>${BRIDGE_SCRIPT}</script>`;
}

let head: string | undefined;

// Blank inert content without shifting offsets, so a tag inside it never receives the head.
function blankNonMarkup(html: string): string {
	const scan = html.replace(
		/<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
		(match) => " ".repeat(match.length),
	);
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	let at = 0;
	for (const match of scan.matchAll(
		/<(\/?)template(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gi,
	)) {
		if (!match[1]) {
			if (depth++ === 0) start = match.index;
		} else if (depth > 0 && --depth === 0) {
			const end = match.index + match[0].length;
			parts.push(scan.slice(at, start), " ".repeat(end - start));
			at = end;
		}
	}
	if (depth > 0) {
		parts.push(scan.slice(at, start), " ".repeat(scan.length - start));
		at = scan.length;
	}
	parts.push(scan.slice(at));
	return parts.join("");
}

/** The document a browser loads for a prepared page: its own markup with conduit's head first. */
export function wrapPage(html: string): string {
	const scan = blankNonMarkup(html);
	head ??= sharedHead();
	// The tag patterns stop at the next `<` outside a quoted value, so matching stays linear.
	const markup = [
		/<meta\s[^<>]*charset/i.test(scan.slice(0, 4096))
			? ""
			: '<meta charset="utf-8">',
		/<meta\s(?:[^"'<>]|"[^"]*"|'[^']*')*name\s*=\s*["']?viewport/i.test(scan)
			? ""
			: '<meta name="viewport" content="width=device-width, initial-scale=1">',
		head,
	].join("");
	// Blank quoted attribute values too, so a `<head>` inside one is not taken for the tag.
	const tags = scan.replace(
		/<[a-z][^\s/<>"']*(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/gi,
		(tag) =>
			tag.replace(/"[^"]*"|'[^']*'/g, (value) => " ".repeat(value.length)),
	);
	const open =
		/<head(?:\s[^<>]*)?>/i.exec(tags) ??
		/<html(?:\s[^<>]*)?>/i.exec(tags) ??
		/^\s*<!doctype[^>]*>/i.exec(html);
	if (!open) return `<!doctype html><head>${markup}</head>${html}`;
	const at = open.index + open[0].length;
	const inserted = /^<head/i.test(open[0]) ? markup : `<head>${markup}</head>`;
	return html.slice(0, at) + inserted + html.slice(at);
}
