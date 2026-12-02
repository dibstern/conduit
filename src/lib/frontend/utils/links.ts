import type { SessionServer } from "../../shared-types.js";

/**
 * Splits plain text around bare http(s) URLs: odd indices are URLs. Trailing
 * punctuation stays outside, as in GFM autolinks, so a URL ending a sentence
 * or clause ("…/differences/,") keeps its comma in the prose.
 */
export function splitUrls(text: string): string[] {
	return text.split(/(https?:\/\/[^\s<>`]*[^\s<>`.,:;!?'")\]])/g);
}

/**
 * Where a localhost link opens (8.7). A link to one of the session's live
 * servers opens through the Preview Gate while the gate serves the port, else
 * as written; any other localhost link opens nowhere (CONTRACT.md 3013-3014),
 * so its `href` is undefined. Undefined for a link that is not local.
 */
export function localLinkTarget(
	written: string,
	servers: readonly Pick<SessionServer, "port" | "gateUrl">[],
): { href: string | undefined } | undefined {
	const url = URL.canParse(written) ? new URL(written) : undefined;
	if (!url || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
		return undefined;
	const server = servers.find(({ port }) => String(port) === url.port);
	return {
		href:
			server &&
			(server.gateUrl
				? `${server.gateUrl}${url.pathname}${url.search}${url.hash}`
				: written),
	};
}
