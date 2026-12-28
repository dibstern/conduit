import type { BrowserTabEntry } from "../../contracts/browser.js";
import type { SessionServer } from "../../shared-types.js";

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

/** Whether conduit is open on the machine it runs on, whose own localhost the servers are at. */
export const onThisMachine = (conduit: Pick<Location, "hostname">) =>
	LOOPBACK.includes(conduit.hostname);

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
	if (!url || !LOOPBACK.includes(url.hostname)) return undefined;
	const server = servers.find(({ port }) => String(port) === url.port);
	return {
		href:
			server &&
			(server.gateUrl
				? `${server.gateUrl}${url.pathname}${url.search}${url.hash}`
				: written),
	};
}

/** Whether the browser lets conduit frame this page: a web page other than conduit, and not plain http inside https. */
function framesIn(
	written: string,
	conduit: Pick<Location, "origin" | "protocol">,
) {
	if (!URL.canParse(written)) return false;
	const page = new URL(written);
	return (
		/^https?:$/.test(page.protocol) &&
		page.origin !== conduit.origin &&
		(conduit.protocol === "http:" || page.protocol === "https:")
	);
}

/** Whether this device opens the page at its own address: any page but a localhost one, or a session's server here. */
const reaches = (
	local: ReturnType<typeof localLinkTarget>,
	serversHere: boolean,
) => !local || (local.href !== undefined && serversHere);

const hostOf = (href: string | undefined) =>
	href === undefined ? undefined : new URL(href).hostname;

/**
 * Where this device can load a tab's page itself, in a frame in conduit: at its own address when the
 * page allows framing and this device reaches it, else through the Preview Gate, which only conduit's
 * tailnet address may frame. Undefined when it can only stream.
 */
export function deviceAddress(
	written: string,
	options: {
		frameable: boolean;
		servers: Parameters<typeof localLinkTarget>[1];
		conduit: Pick<Location, "origin" | "protocol" | "hostname">;
		/** Whether the session runs on this device, so its localhost is this one's. */
		serversHere: boolean;
	},
): string | undefined {
	const { frameable, servers, conduit, serversHere } = options;
	const local = localLinkTarget(written, servers);
	if (frameable && reaches(local, serversHere) && framesIn(written, conduit))
		return written;
	return local?.href !== written && hostOf(local?.href) === conduit.hostname
		? local?.href
		: undefined;
}

/**
 * Where this device can load the page you sent a tab to, or undefined when it can only stream. It
 * takes the same redirects from the same start, so where they ended must load here too, and a
 * Preview Gate keeps only redirects within its own server.
 */
export function landingHere(
	{ sentUrl, landed }: NonNullable<BrowserTabEntry["yours"]>,
	options: Omit<Parameters<typeof deviceAddress>[1], "frameable">,
): string | undefined {
	if (!landed) return undefined;
	const { frameable } = landed;
	const start = deviceAddress(sentUrl, { ...options, frameable });
	const end = deviceAddress(landed.url, { ...options, frameable });
	if (!start || !end) return undefined;
	return end === landed.url || new URL(end).origin === new URL(start).origin
		? start
		: undefined;
}
