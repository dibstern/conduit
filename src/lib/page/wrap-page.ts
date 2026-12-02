// Finding where to inject, past comments, raw text and templates, is adapted from t3code's
// packages/shared/src/htmlRender.ts (MIT License, Copyright (c) 2026 T3 Tools Inc.).

import { readFileSync } from "node:fs";
import {
	PAGE_FOCUS_CHANGED_METHOD,
	PAGE_HOST_CONTEXT_CHANGED_METHOD,
	PAGE_KEY_DOWN_METHOD,
	PAGE_OPEN_IMAGE_METHOD,
	PAGE_OPEN_LINK_METHOD,
	PAGE_SIZE_CHANGED_METHOD,
} from "../contracts/page.js";
import { PAGE_FORWARDED_SHORTCUTS } from "../contracts/page-constants.js";

// Read beside this module, so copy:assets ships these files under dist/src/lib/frontend.
const frontendFile = (path: string) =>
	readFileSync(new URL(`../frontend/${path}`, import.meta.url));

// Takes the theme from the URL fragment, then, inside a frame, from parent messages; the
// root attribute it sets overrides the OS appearance. Framed, the page never scrolls: it
// posts the document height whenever it changes, so the parent can size the frame to fit.
// Element resizes miss content positioned outside the body, so DOM changes, loads and frame
// resizes measure again. A frame that fits hides that content from scrollHeight, so the page
// shrinks only when its flow height changes; if positioned content still overflows the
// smaller frame, its resize reports the taller height again.
// The sandbox cannot open a tab, so a click on an http: or https: link or on an image, and Esc
// or one of conduit's shortcuts, go to the parent to act on. Only trusted events go, after the
// page's own handlers: a click or key the page handled is the page's, and a text field keeps
// its keys but Esc. The page also reports focus entering and leaving the frame, which the
// parent sees no event for when focus moves between frames.
const BRIDGE_SCRIPT = `(function(){var d=document.documentElement,t=function(v){if(v==="light"||v==="dark")d.setAttribute("data-conduit-theme",v);};t((/[#&]theme=(\\w+)/.exec(location.hash)||[])[1]);if(window.parent===window)return;d.style.overflowY="hidden";window.addEventListener("message",function(e){var m=e.data;if(e.source===window.parent&&m&&m.method===${JSON.stringify(PAGE_HOST_CONTEXT_CHANGED_METHOD)}&&m.params)t(m.params.theme);});var h,r,o,z=function(){var b=Math.ceil(d.getBoundingClientRect().height),v=d.scrollHeight>d.clientHeight?d.scrollHeight:b!==r?b:h;r=b;if(v===h)return;h=v;window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(PAGE_SIZE_CHANGED_METHOD)},params:{height:v}},"*");};if(window.ResizeObserver){o=new ResizeObserver(z);o.observe(d);}document.addEventListener("DOMContentLoaded",function(){if(o&&document.body)o.observe(document.body);new MutationObserver(z).observe(d,{subtree:true,childList:true,attributes:true,characterData:true});z();});document.addEventListener("load",z,true);window.addEventListener("load",z);window.addEventListener("resize",z);var p=function(m,q){window.parent.postMessage({jsonrpc:"2.0",method:m,params:q},"*");},l=function(n,g){window.addEventListener(n,function(e){if(!e.isTrusted)return;var f=function(v){window.removeEventListener(n,f);if(v===e&&!e.defaultPrevented)g(e,e.composedPath()[0]);};window.addEventListener(n,f);setTimeout(function(){window.removeEventListener(n,f);});},true);},s=${JSON.stringify(PAGE_FORWARDED_SHORTCUTS)};window.addEventListener("focus",function(){p(${JSON.stringify(PAGE_FOCUS_CHANGED_METHOD)},{focused:true});});window.addEventListener("blur",function(){p(${JSON.stringify(PAGE_FOCUS_CHANGED_METHOD)},{focused:false});});l("click",function(e,t){var a=e.composedPath().find(function(n){return n.matches&&n.matches("a[href]");}),u;if(a){try{u=new URL(a.getAttribute("href"),document.baseURI);}catch(x){return;}if(/^https?:$/.test(u.protocol)&&u.href.split("#")[0]!==location.href.split("#")[0]){e.preventDefault();p(${JSON.stringify(PAGE_OPEN_LINK_METHOD)},{url:u.href});}}else if(t.tagName==="IMG"&&!t.closest("button")&&(u=t.currentSrc||t.src))p(${JSON.stringify(PAGE_OPEN_IMAGE_METHOD)},{src:u});});l("keydown",function(e,t){var c=e.metaKey||e.ctrlKey;if(e.isComposing)return;if(e.key!=="Escape"){if(t.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)||!(c&&!e.altKey&&s[e.shiftKey?"commandShift":"command"].indexOf(e.key.toLowerCase())>-1||e.altKey&&!c&&!e.shiftKey&&/^Digit\\d$/.test(e.code)))return;e.preventDefault();}p(${JSON.stringify(PAGE_KEY_DOWN_METHOD)},{key:e.key,code:e.code,metaKey:e.metaKey,ctrlKey:e.ctrlKey,shiftKey:e.shiftKey,altKey:e.altKey,repeat:e.repeat});});})();`;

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
	// :where keeps each rule at :root's specificity, so a page can still override a token.
	const style = `${faces.join("")}:root{${dark}}:root:where([data-conduit-theme=light]){${light}}@media (prefers-color-scheme: light){:root:where(:not([data-conduit-theme=dark])){${light}}}${BASE_CSS}`;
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
