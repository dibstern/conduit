import {
	BROWSER_STREAM_FORMAT,
	BROWSER_STREAM_PATH,
	type BrowserTabId,
	type BrowserViewerKind,
} from "../../contracts/browser.js";
import { pairedProtocol } from "../../contracts/environment.js";
import type { Machine } from "./environments.svelte.js";

export async function openViewer(
	machine: Machine,
	tabId: BrowserTabId,
	viewer: BrowserViewerKind,
	lifetime?: AbortSignal,
) {
	if (!machine.rights?.interactive)
		throw new DOMException("Interactive access required", "NotAllowedError");
	const path = `${BROWSER_STREAM_PATH}?${new URLSearchParams({ tabId, viewer, format: BROWSER_STREAM_FORMAT })}`;
	const { ticket, signal } = await machine.authorize(path);
	lifetime?.throwIfAborted();
	const url = new URL(path, machine.profile.origin);
	url.protocol = "wss:";
	const socket = new WebSocket(url, [pairedProtocol, ticket]);
	const close = () => socket.close();
	signal.addEventListener("abort", close, { once: true });
	socket.addEventListener(
		"close",
		() => signal.removeEventListener("abort", close),
		{ once: true },
	);
	return socket;
}

export async function loadAttachment(
	machine: Machine,
	slug: string,
	hash: string,
): Promise<Blob> {
	const path = `/environment/attachment/${encodeURIComponent(slug)}/${encodeURIComponent(hash)}`;
	const { ticket, signal } = await machine.authorize(path);
	const response = await fetch(machine.profile.origin + path, {
		method: "POST",
		body: new URLSearchParams({ ticket }),
		cache: "no-store",
		credentials: "omit",
		redirect: "error",
		referrerPolicy: "no-referrer",
		signal,
	});
	if (!response.ok)
		throw new DOMException("Attachment unavailable", "NetworkError");
	const blob = await response.blob();
	signal.throwIfAborted();
	return blob;
}

// Only images may be displayed inline. A download is always an opaque binary
// blob, even when a host supplies an HTML content type.
export async function attachmentUrl(
	machine: Machine,
	slug: string,
	hash: string,
	inline: boolean,
) {
	const signal = machine.signal;
	const content = await loadAttachment(machine, slug, hash);
	if (inline && !/^image\/(png|jpeg|webp|gif|avif)$/.test(content.type))
		throw new DOMException("Invalid image", "NotSupportedError");
	const url = URL.createObjectURL(
		inline
			? content
			: new Blob([content], { type: "application/octet-stream" }),
	);
	const release = () => {
		signal.removeEventListener("abort", release);
		URL.revokeObjectURL(url);
	};
	signal.addEventListener("abort", release, { once: true });
	return { url, release };
}

export async function navigatePage(
	machine: Machine,
	frame: HTMLIFrameElement,
	slug: string,
	hash: string,
) {
	const build = machine.buildId;
	if (!build) throw new DOMException("Build unavailable", "InvalidStateError");
	const path = `/environment/page/${encodeURIComponent(slug)}/${encodeURIComponent(hash)}/${encodeURIComponent(build)}`;
	const { ticket, signal } = await machine.authorize(path);
	if (!frame.isConnected || machine.buildId !== build)
		throw new DOMException("Page replaced", "AbortError");
	const form = document.createElement("form");
	const input = document.createElement("input");
	input.type = "hidden";
	input.name = "ticket";
	input.value = ticket;
	form.append(input);
	form.method = "post";
	form.action = machine.profile.origin + path;
	frame.setAttribute("sandbox", "allow-scripts allow-forms");
	frame.referrerPolicy = "no-referrer";
	// Set the browsing context's name before insertion. Renaming a live
	// sandboxed frame can leave form.target pointing at a new window.
	const parent = frame.parentNode;
	const next = frame.nextSibling;
	frame.remove();
	frame.name = crypto.randomUUID();
	parent?.insertBefore(frame, next);
	form.target = frame.name;
	document.body.append(form);
	try {
		form.submit();
	} finally {
		form.remove();
	}
	const clear = () => (frame.src = "about:blank");
	signal.addEventListener("abort", clear, { once: true });
	return () => {
		signal.removeEventListener("abort", clear);
		clear();
	};
}
