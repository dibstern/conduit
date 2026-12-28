import { Schema } from "effect";
import {
	PageKeyDownSchema,
	PageOpenImageSchema,
	PageOpenLinkSchema,
} from "../../contracts/page.js";
import { sessionRef } from "../stores/environment-session.svelte.js";
import { findSession } from "../stores/session.svelte.js";
import { openMediaViewer } from "../stores/ui.svelte.js";
import { localLinkTarget } from "./links.js";

const isOpenLink = Schema.is(PageOpenLinkSchema);
const isOpenImage = Schema.is(PageOpenImageSchema);
const isKeyDown = Schema.is(PageKeyDownSchema);
function readerLink(url: string, id: string) {
	// A remote page cannot direct this browser to an unrelated local server.
	const servers = sessionRef(id) ? [] : (findSession(id)?.servers ?? []);
	const local = localLinkTarget(url, servers);
	return local ? local.href : url;
}

/**
 * Does what the reader asked for in a page frame: open a link or an image, run one of conduit's
 * keys, or leave the page with Esc. The caller has checked the message came from this frame, as
 * any other window can post the same. These act on conduit, so they also need the reader in the
 * frame: it has focus, and a click or key there gave conduit transient activation. Esc never
 * gives activation, and all it does is leave the page.
 */
export function actOnReaderMessage(
	frame: HTMLIFrameElement,
	message: unknown,
	{
		sessionId,
		onEscape,
		imageOpener,
	}: {
		sessionId: string | undefined;
		onEscape: () => void;
		imageOpener: HTMLElement | null;
	},
): void {
	if (document.activeElement !== frame) return;
	if (isKeyDown(message) && message.params.key === "Escape") {
		onEscape();
		return;
	}
	if (!navigator.userActivation.isActive) return;
	if (isOpenLink(message)) {
		// The parent opens the tab: the sandbox has no allow-popups. Localhost goes through the Preview Gate.
		const href = readerLink(message.params.url, sessionId ?? "");
		if (href !== undefined) window.open(href, "_blank", "noopener,noreferrer");
	} else if (isOpenImage(message))
		openMediaViewer({ kind: "image", src: message.params.src }, imageOpener);
	else if (isKeyDown(message))
		frame.dispatchEvent(
			new KeyboardEvent("keydown", {
				...message.params,
				bubbles: true,
				cancelable: true,
			}),
		);
}
