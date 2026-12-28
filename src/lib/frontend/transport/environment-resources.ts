import {
	BROWSER_STREAM_FORMAT,
	BROWSER_STREAM_PATH,
	type BrowserTabId,
	type BrowserViewerKind,
} from "../../contracts/browser.js";
import { pairedProtocol } from "../../contracts/environment.js";
import {
	localId,
	machineFor,
	sessionRef,
} from "../stores/environment-session.svelte.js";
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

// A project key carries its grant, including when the session changes
// between a thumbnail and opening its full-size viewer.
export interface MediaResource {
	readonly project: string;
	readonly hash: string;
}
export function remoteResource(
	project: string,
	hash: string,
): MediaResource | undefined {
	return sessionRef(project) ? { project, hash } : undefined;
}

export function imageSource(project: string, hash: string) {
	const resource = remoteResource(project, hash);
	return resource
		? { src: "", resource }
		: { src: `/p/${encodeURIComponent(project)}/attachments/${hash}` };
}

function mediaOwner(project: string) {
	const ref = sessionRef(project);
	const machine = ref && machineFor(ref);
	if (machine?.phase === "Online") return machine;
	return undefined;
}
export function watchImage(
	resource: MediaResource,
	show: (url: string) => void,
	fail: () => void,
) {
	const { project, hash } = resource;
	const owner = mediaOwner(project);
	if (!owner) {
		fail();
		return;
	}
	const request = new AbortController();
	let release: (() => void) | undefined;
	void attachmentUrl(owner, localId(project), hash, true, request.signal)
		.then((image) => {
			if (request.signal.aborted) {
				image.release();
				return;
			}
			release = image.release;
			show(image.url);
		})
		.catch(() => {
			if (!request.signal.aborted) fail();
		});
	return () => {
		request.abort();
		release?.();
	};
}

function pagePath(machine: Machine, slug: string, hash: string) {
	const build = machine.buildId;
	if (!build) throw new DOMException("Build unavailable", "InvalidStateError");
	return `/environment/page/${encodeURIComponent(slug)}/${encodeURIComponent(hash)}/${encodeURIComponent(build)}`;
}

export function watchPage(
	frame: HTMLIFrameElement,
	resource: MediaResource,
	theme: string,
	loaded: () => boolean,
	fail: (reason: string) => void,
) {
	const machine = mediaOwner(resource.project);
	if (!machine) {
		fail("Machine unavailable.");
		return;
	}
	const slug = localId(resource.project);
	const request = new AbortController();
	const signal = AbortSignal.any([machine.signal, request.signal]);
	const failed = () => {
		if (!signal.aborted && !loaded())
			fail("The machine could not load this page.");
	};
	// Never inspect an opaque frame's DOM. A missing size report after a
	// navigation may be an error document. Inspect with a separate ticket.
	const inspect = () => {
		if (loaded()) return;
		void readResource(machine, pagePath(machine, slug, resource.hash), signal)
			.then((response) => {
				void response.body?.cancel();
			})
			.catch(failed);
	};
	void navigatePage(machine, frame, slug, resource.hash, theme, signal)
		.then(() => frame.addEventListener("load", inspect, { signal }))
		.catch(failed);
	return () => request.abort();
}

export async function loadAttachment(
	machine: Machine,
	slug: string,
	hash: string,
	lifetime?: AbortSignal,
): Promise<Blob> {
	const path = `/environment/attachment/${encodeURIComponent(slug)}/${encodeURIComponent(hash)}`;
	const response = await readResource(machine, path, lifetime);
	return response.blob();
}
async function readResource(
	machine: Machine,
	path: string,
	lifetime?: AbortSignal,
) {
	const { ticket, signal } = await machine.authorize(path, lifetime);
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
		throw new DOMException("Resource unavailable", "NetworkError");
	return response;
}

// Only images may be displayed inline. A download is always an opaque binary
// blob, even when a host supplies an HTML content type.
export async function attachmentUrl(
	machine: Machine,
	slug: string,
	hash: string,
	inline: boolean,
	lifetime?: AbortSignal,
) {
	const signal = lifetime
		? AbortSignal.any([machine.signal, lifetime])
		: machine.signal;
	const content = await loadAttachment(machine, slug, hash, signal);
	signal.throwIfAborted();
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
	theme?: string,
	lifetime?: AbortSignal,
) {
	const build = machine.buildId;
	const path = pagePath(machine, slug, hash);
	const { ticket, signal } = await machine.authorize(path, lifetime);
	if (!frame.isConnected || machine.buildId !== build)
		throw new DOMException("Page replaced", "AbortError");
	const form = document.createElement("form");
	const input = document.createElement("input");
	input.type = "hidden";
	input.name = "ticket";
	input.value = ticket;
	form.append(input);
	form.method = "post";
	form.action =
		machine.profile.origin +
		path +
		(theme ? "#theme=" + encodeURIComponent(theme) : "");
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
