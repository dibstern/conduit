// The one prepare step html_preview and html_render share, so the agent checks
// exactly the page readers get: inline the local images the session may read,
// scan for layouts a growing frame cannot hold, and hash the result.
//
// Image references are untrusted paths. Each one is resolved to its real path,
// which must sit inside one of the session's Effective Folders; the file is
// opened without following a final symlink and checked again after opening, so
// a path swapped between the check and the read is refused. A process that
// keeps swapping a folder on the way, timed around each check, can still win:
// Node has no openat, and on macOS no way to ask an open file for its path.
// Bytes are sniffed, never trusted by extension.
//
// The byte sniffing, SVG root check and viewport unit pattern are ported from
// t3code (apps/server/src/htmlRender/HtmlRender.ts), and the surrogate-safe
// clip from apps/server/src/htmlRender/headlessChrome.ts, MIT License,
// Copyright (c) 2026 T3 Tools Inc.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Data, Effect, Schema } from "effect";
import type { JSDOM } from "jsdom";
import {
	type PageAppearance,
	type PageCheckReport,
	PageId,
	PreviewId,
} from "../contracts/page.js";
import {
	PAGE_IMAGE_MAX_BYTES,
	PAGE_IMAGES_MAX_TOTAL_BYTES,
	PAGE_PREPARED_MAX_BYTES,
	PAGE_REPORT_MAX_LIST_ENTRIES,
	PAGE_REPORT_MAX_TEXT_CHARS,
} from "../contracts/page-constants.js";

export class PageTooLarge extends Data.TaggedError("PageTooLarge")<{
	readonly bytes: number;
}> {
	get message(): string {
		return `The page is over ${PAGE_PREPARED_MAX_BYTES / 1024 / 1024} MiB once its images are inlined. Use fewer or smaller images, or reference each image once.`;
	}
}

/** Where the session may read images from. */
export interface PageFolders {
	/** Relative references resolve against this: the session's working directory. */
	readonly workingDirectory: string;
	readonly effectiveFolders: readonly string[];
}

export interface PreparedPage {
	readonly html: string;
	readonly missingImages: PageCheckReport["missingImages"];
	readonly layoutFindings: PageCheckReport["layoutFindings"];
}

type MissingReason =
	PageCheckReport["missingImages"]["entries"][number]["reason"];
type Finding = PageCheckReport["layoutFindings"]["entries"][number];
type Loaded =
	| { readonly dataUrl: string }
	| { readonly missing: MissingReason };

const decodePageId = Schema.decodeUnknownSync(PageId);

/** The page id: the prepared page and its title, so publishing twice converges. */
export const pageIdOf = (html: string, title: string): PageId =>
	decodePageId(
		createHash("sha256")
			.update(`${title.length}:${title}`)
			.update(html)
			.digest("hex"),
	);

const decodePreviewId = Schema.decodeUnknownSync(PreviewId);

/** The preview id: the prepared page at one width and appearance, so a retried preview converges. */
export const previewIdOf = (
	html: string,
	width: number,
	appearance: PageAppearance,
): PreviewId =>
	decodePreviewId(
		createHash("sha256")
			.update(`${width}:${appearance}:`)
			.update(html)
			.digest("hex"),
	);

// Comments and strings are matched whole so a url() inside one is skipped; an
// unterminated one runs to the end, keeping the pattern linear. A quoted url()
// may have comments before its closing parenthesis. Every run of spaces or
// comments can be matched one way only, so a url() that never closes fails fast.
const CSS_URL =
	/\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\]|\\[\s\S])*(?:"|$)|'(?:[^'\\]|\\[\s\S])*(?:'|$)|\burl\(\s*(?:"([^"]*)"(?:\s|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/)*|'([^']*)'(?:\s|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/)*|([^"'()\s]+)\s*)?\)/gi;
const CSS_COMMENT = /\/\*[\s\S]*?(?:\*\/|$)/g;
// The lookbehind skips base64 runs, such as an inlined image that happens to contain "1vh".
const VIEWPORT_HEIGHT_UNIT =
	/(?<![\w.+/])(?:\d+(?:\.\d+)?|\.\d+)([sld]?vh)(?![\w-])/gi;
// A rule starts at the beginning or after a brace; trying every other start is quadratic.
const CSS_RULE = /(?<=^|[{}])([^{}]*)\{([^{}]*)\}/g;
// The subject is the root or body by its type or by :root, unless a pseudo-element sizes something else.
const ROOT_SELECTOR = /^(?:html|body)(?![\w-])|:root(?![\w-])/i;
const PSEUDO_ELEMENT = /::|:(?:before|after|first-line|first-letter)(?![\w-])/i;
const FULL_HEIGHT = /(?:^|;)\s*(height\s*:\s*100(?:\.0*)?%[^;]*)/i;
const URL_SCHEME = /^[a-z][a-z\d+.-]*:/i;

/** A report entry's text, cut to the cap without splitting a surrogate pair. */
export const clip = (text: string) => {
	if (text.length <= PAGE_REPORT_MAX_TEXT_CHARS) return text;
	// Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
	const end = PAGE_REPORT_MAX_TEXT_CHARS - 1;
	const last = text.charCodeAt(end - 1);
	return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)}…`;
};

/** Distinct entries in first-seen order, with the rest past the list cap counted. */
const capped = <T>(entries: readonly T[], key: (entry: T) => string) => {
	const unique = [
		...new Map(entries.map((entry) => [key(entry), entry])).values(),
	];
	return {
		entries: unique.slice(0, PAGE_REPORT_MAX_LIST_ENTRIES),
		dropped: Math.max(0, unique.length - PAGE_REPORT_MAX_LIST_ENTRIES),
	};
};

const escapeAttribute = (value: string) =>
	value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

const latin1 = (bytes: Uint8Array, start: number, end: number) =>
	String.fromCharCode(...bytes.subarray(start, end));

/** PNG, JPEG, GIF, WebP or SVG, by content. */
const imageMime = (bytes: Uint8Array): string | undefined => {
	const head = latin1(bytes, 0, 12);
	if (head.startsWith("\x89PNG")) return "image/png";
	if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
	if (head.startsWith("GIF8")) return "image/gif";
	if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP")
		return "image/webp";
	return hasSvgRoot(new TextDecoder().decode(bytes.subarray(0, 4096)))
		? "image/svg+xml"
		: undefined;
};

const after = (text: string, token: string, from: number) => {
	const at = text.indexOf(token, from);
	return at === -1 ? -1 : at + token.length;
};

const hasSvgRoot = (text: string) => {
	let at = 0;
	while (at !== -1) {
		while (/\s/.test(text.charAt(at))) at += 1;
		if (text.startsWith("<?", at)) at = after(text, "?>", at + 2);
		else if (text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
		else if (text.slice(at, at + 9).toLowerCase() === "<!doctype")
			at = afterDoctype(text, at + 9);
		// XML names are case-sensitive, and only these characters can end one here.
		else return /^<svg[ \t\r\n/>]/.test(text.slice(at, at + 5));
	}
	return false;
};

const afterDoctype = (text: string, from: number) => {
	let inSubset = false;
	let at = from;
	while (at !== -1 && at < text.length) {
		const char = text[at];
		if (char === '"' || char === "'") at = after(text, char, at + 1);
		else if (inSubset && text.startsWith("<!--", at))
			at = after(text, "-->", at + 4);
		else if (inSubset && text.startsWith("<?", at))
			at = after(text, "?>", at + 2);
		else if (char === ">" && !inSubset) return at + 1;
		else {
			if (char === "[") inSubset = true;
			else if (char === "]") inSubset = false;
			at += 1;
		}
	}
	return -1;
};

const isWithin = (root: string, path: string) => {
	const within = relative(root, path);
	return (
		within !== ".." && !within.startsWith(`..${sep}`) && !isAbsolute(within)
	);
};

/**
 * The local file a reference names, or undefined for one left as written:
 * remote and data: URLs, fragments and empty references.
 */
const localPath = (reference: string, workingDirectory: string) => {
	if (
		reference === "" ||
		reference.startsWith("#") ||
		reference.startsWith("//")
	)
		return undefined;
	if (!URL_SCHEME.test(reference)) return resolve(workingDirectory, reference);
	if (!/^file:/i.test(reference)) return undefined;
	try {
		return fileURLToPath(reference);
	} catch {
		// A file: URL naming another host, or one that is not a path at all.
		return null;
	}
};

/** The srcset candidates: each URL and its descriptors, per the HTML parsing rules. */
const srcsetCandidates = (srcset: string) => {
	const candidates: { url: string; descriptors: string }[] = [];
	let at = 0;
	while (at < srcset.length) {
		while (at < srcset.length && /[\s,]/.test(srcset.charAt(at))) at += 1;
		if (at >= srcset.length) break;
		const urlStart = at;
		while (at < srcset.length && !/\s/.test(srcset.charAt(at))) at += 1;
		let url = srcset.slice(urlStart, at);
		if (url.endsWith(",")) {
			candidates.push({ url: url.replace(/,+$/, ""), descriptors: "" });
			continue;
		}
		const descriptorStart = at;
		let parens = false;
		while (at < srcset.length) {
			const char = srcset.charAt(at);
			if (char === "(") parens = true;
			else if (char === ")") parens = false;
			else if (char === "," && !parens) break;
			at += 1;
		}
		url = url.trim();
		candidates.push({
			url,
			descriptors: srcset.slice(descriptorStart, at).trim(),
		});
		at += 1;
	}
	return candidates;
};

const VIEWPORT_KINDS = ["vh", "svh", "lvh", "dvh"] as const;

/** The declaration around a match, as the agent wrote it. */
const declarationAt = (css: string, index: number) => {
	const start =
		Math.max(css.lastIndexOf(";", index), css.lastIndexOf("{", index)) + 1;
	const ends = [css.indexOf(";", index), css.indexOf("}", index)].filter(
		(end) => end !== -1,
	);
	return css.slice(start, Math.min(css.length, ...ends)).trim();
};

/** Viewport height units, and height: 100% on html, body or :root. */
const layoutFindings = (source: string): Finding[] => {
	// Comments, strings and url() contents cannot set a size, and a file name can say "100vh".
	const css = source.replace(CSS_URL, (match) =>
		match.startsWith("/*") ? " " : /^["']/.test(match) ? '""' : "url()",
	);
	const findings: Finding[] = [];
	for (const match of css.matchAll(VIEWPORT_HEIGHT_UNIT)) {
		const unit = match[1]?.toLowerCase();
		const kind = VIEWPORT_KINDS.find((known) => known === unit);
		if (kind)
			findings.push({ kind, excerpt: clip(declarationAt(css, match.index)) });
	}
	for (const [, selectors = "", block = ""] of css.matchAll(CSS_RULE)) {
		const declaration = FULL_HEIGHT.exec(block)?.[1];
		if (declaration === undefined) continue;
		// The subject is a selector's last compound: body > main is not the body.
		const roots = selectors
			.split(",")
			.map((selector) => selector.trim())
			.filter((selector) => {
				const subject = selector.split(/\s*[>+~]\s*|\s+/).at(-1) ?? "";
				return ROOT_SELECTOR.test(subject) && !PSEUDO_ELEMENT.test(subject);
			});
		if (roots.length > 0)
			findings.push({
				kind: "full-height-root",
				excerpt: clip(`${roots.join(", ")} { ${declaration.trim()} }`),
			});
	}
	return findings;
};

/** jsdom types every location as a plain one; an element's also spans its attributes. */
type SourceLocation = NonNullable<ReturnType<JSDOM["nodeLocation"]>>;
type ElementLocation = SourceLocation & {
	readonly attrs?: Readonly<Record<string, SourceLocation>>;
};

let jsdom: Promise<typeof import("jsdom")> | undefined;

const prepare = async (
	html: string,
	folders: PageFolders,
): Promise<PreparedPage> => {
	// jsdom takes hundreds of milliseconds to load, and most daemons never publish a page.
	jsdom ??= import("jsdom");
	const { JSDOM, VirtualConsole } = await jsdom;
	// A silent console: jsdom reports CSS it cannot parse, which is the agent's to fix.
	const dom = new JSDOM(html, {
		includeNodeLocations: true,
		virtualConsole: new VirtualConsole(),
	});
	const { HTMLTemplateElement } = dom.window;
	function* elementsOf(root: ParentNode): Generator<Element> {
		for (const element of root.querySelectorAll("*")) {
			yield element;
			if (element instanceof HTMLTemplateElement)
				yield* elementsOf(element.content);
		}
	}
	const roots = (
		await Promise.all(
			folders.effectiveFolders.map((folder) =>
				realpath(folder).catch(() => undefined),
			),
		)
	).filter((root) => root !== undefined);

	const missing: { reference: string; reason: MissingReason }[] = [];
	const findings: Finding[] = [];
	const byPath = new Map<string, Loaded>();
	const byRealPath = new Map<string, Loaded>();
	let inlinedBytes = 0;
	// Checked as each image goes in, so a page that repeats one image cannot
	// build a string far past the cap before the check sees it.
	let preparedBytes = Buffer.byteLength(html);
	const check = (bytes: number) => {
		if (bytes > PAGE_PREPARED_MAX_BYTES) throw new PageTooLarge({ bytes });
	};

	const readImage = async (path: string): Promise<Loaded> => {
		const real = await realpath(path).catch(() => undefined);
		if (real === undefined) return { missing: "not-found" };
		if (!roots.some((root) => isWithin(root, real)))
			return { missing: "outside-folders" };
		const known = byRealPath.get(real);
		if (known) return known;
		// No final symlink, and no waiting on a FIFO's writer.
		const file = await open(
			real,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		).catch(() => undefined);
		if (file === undefined) return { missing: "not-found" };
		try {
			const opened = await file.stat();
			if (!opened.isFile()) return { missing: "not-an-image" };
			// A folder on the way swapped for a symlink after the check opens some
			// other file, so the checked path must still name the file we hold.
			const [again, current] = await Promise.all([
				realpath(real).catch(() => undefined),
				stat(real).catch(() => undefined),
			]);
			if (
				again !== real ||
				current?.dev !== opened.dev ||
				current?.ino !== opened.ino
			)
				return { missing: "outside-folders" };
			const limit = Math.min(
				PAGE_IMAGE_MAX_BYTES,
				PAGE_IMAGES_MAX_TOTAL_BYTES - inlinedBytes,
			);
			if (opened.size > limit) return { missing: "too-large" };
			// The file can grow after the stat: read one byte past the limit to see it.
			const buffer = Buffer.alloc(limit + 1);
			let length = 0;
			while (length < buffer.length) {
				const { bytesRead } = await file.read(
					buffer,
					length,
					buffer.length - length,
				);
				if (bytesRead === 0) break;
				length += bytesRead;
			}
			if (length > limit) return { missing: "too-large" };
			const bytes = buffer.subarray(0, length);
			const mime = imageMime(bytes);
			if (mime === undefined) return { missing: "not-an-image" };
			inlinedBytes += length;
			const loaded = {
				dataUrl: `data:${mime};base64,${bytes.toString("base64")}`,
			};
			byRealPath.set(real, loaded);
			return loaded;
		} finally {
			await file.close();
		}
	};

	/** The data URL to put in place of a reference, or undefined to leave it as written. */
	const inline = async (raw: string) => {
		const reference = raw.trim();
		const path = localPath(reference, folders.workingDirectory);
		if (path === undefined) return undefined;
		let loaded: Loaded = { missing: "not-found" };
		if (path !== null) {
			loaded = byPath.get(path) ?? (await readImage(path));
			byPath.set(path, loaded);
		}
		if ("dataUrl" in loaded) return loaded.dataUrl;
		missing.push({ reference: clip(reference), reason: loaded.missing });
		return undefined;
	};

	const inlineCss = async (css: string) => {
		const parts: string[] = [];
		let cursor = 0;
		// Counted for real when the caller replaces the CSS; checked here as it grows.
		let added = 0;
		for (const match of css.matchAll(CSS_URL)) {
			const reference = match[1] ?? match[2] ?? match[3];
			if (reference === undefined) continue;
			const dataUrl = await inline(reference);
			if (dataUrl === undefined) continue;
			const text = `url("${dataUrl}")`;
			added += text.length - Buffer.byteLength(match[0]);
			check(preparedBytes + added);
			parts.push(css.slice(cursor, match.index), text);
			cursor = match.index + match[0].length;
		}
		if (cursor === 0) return undefined;
		parts.push(css.slice(cursor));
		return parts.join("");
	};

	const edits: { start: number; end: number; text: string }[] = [];
	const replace = (span: SourceLocation, text: string) => {
		preparedBytes +=
			Buffer.byteLength(text) -
			Buffer.byteLength(html.slice(span.startOffset, span.endOffset));
		check(preparedBytes);
		edits.push({ start: span.startOffset, end: span.endOffset, text });
	};

	for (const element of elementsOf(dom.window.document)) {
		const location: ElementLocation | null | undefined =
			dom.nodeLocation(element);
		if (element.localName === "style")
			for (const child of element.childNodes) {
				const span = dom.nodeLocation(child);
				if (child.nodeType !== child.TEXT_NODE || !span) continue;
				// The source text, not the node's, so offsets stay exact.
				const css = html.slice(span.startOffset, span.endOffset);
				findings.push(...layoutFindings(css));
				const inlined = await inlineCss(css);
				if (inlined !== undefined) replace(span, inlined);
			}
		const style = element.getAttribute("style");
		const styleSpan = location?.attrs?.["style"];
		if (style !== null) {
			findings.push(...layoutFindings(style));
			const declaration = FULL_HEIGHT.exec(
				style.replace(CSS_COMMENT, " "),
			)?.[1];
			if (
				declaration !== undefined &&
				(element.localName === "html" || element.localName === "body")
			)
				findings.push({
					kind: "full-height-root",
					excerpt: clip(`<${element.localName} style="${declaration.trim()}">`),
				});
			const inlined = await inlineCss(style);
			if (inlined !== undefined && styleSpan)
				replace(styleSpan, `style="${escapeAttribute(inlined)}"`);
		}
		if (element.localName !== "img" && element.localName !== "source") continue;
		const src = element.getAttribute("src");
		const srcSpan = location?.attrs?.["src"];
		if (src !== null && srcSpan) {
			const dataUrl = await inline(src);
			if (dataUrl !== undefined) replace(srcSpan, `src="${dataUrl}"`);
		}
		const srcset = element.getAttribute("srcset");
		const srcsetSpan = location?.attrs?.["srcset"];
		if (srcset !== null && srcsetSpan) {
			let changed = false;
			// Checked as it grows, like CSS: one image repeated must not build the attribute first.
			let added = 0;
			const candidates: string[] = [];
			for (const candidate of srcsetCandidates(srcset)) {
				const dataUrl = await inline(candidate.url);
				if (dataUrl !== undefined) {
					changed = true;
					added += dataUrl.length - Buffer.byteLength(candidate.url);
					check(preparedBytes + added);
				}
				candidates.push(
					[dataUrl ?? candidate.url, candidate.descriptors]
						.filter((part) => part !== "")
						.join(" "),
				);
			}
			if (changed)
				replace(
					srcsetSpan,
					`srcset="${escapeAttribute(candidates.join(", "))}"`,
				);
		}
	}
	dom.window.close();

	const parts: string[] = [];
	let cursor = 0;
	for (const edit of edits.sort((a, b) => a.start - b.start)) {
		parts.push(html.slice(cursor, edit.start), edit.text);
		cursor = edit.end;
	}
	parts.push(html.slice(cursor));
	return {
		html: parts.join(""),
		missingImages: capped(
			missing,
			(entry) => `${entry.reason}\0${entry.reference}`,
		),
		layoutFindings: capped(
			findings,
			(finding) => `${finding.kind}\0${finding.excerpt}`,
		),
	};
};

/**
 * Inline local images, scan the layout and report what could not be inlined.
 * Fails only when the prepared page is over its cap; a layout finding is the
 * caller's to act on, since preview reports it and publish rejects it.
 */
export const preparePage = (html: string, folders: PageFolders) =>
	Effect.tryPromise({
		try: () => prepare(html, folders),
		catch: (cause) => cause,
	}).pipe(
		Effect.catch((cause) =>
			cause instanceof PageTooLarge ? Effect.fail(cause) : Effect.die(cause),
		),
	);
