// Feed the actual client and daemon through loopback in one process. The
// browser harness separately proves real origin, cookie and TLS behavior.
// Exercise two consumers, replacement during reconnect, stale callbacks,
// profile persistence and transient failure before a successful retry.
import { JSDOM } from "jsdom";
import { expect, vi } from "vitest";
import WebSocket from "ws";
import { BrowserTabId } from "../../../src/lib/contracts/browser.js";
import { HostClock } from "../../../src/lib/frontend/stores/clock.svelte.js";
import {
	attachmentUrl,
	navigatePage,
	openViewer,
} from "../../../src/lib/frontend/transport/environment-resources.js";
import {
	acceptInvitation,
	machines,
	pairing,
	proposeInvitation,
	watchMachines,
} from "../../../src/lib/frontend/transport/environments.svelte.js";
import {
	type Invitation,
	invitationLink,
} from "../../../src/lib/frontend/transport/pairing.js";
import { disposeRuntime } from "../../../src/lib/frontend/transport/runtime.js";

export async function verifyShell(input: {
	origin: string;
	slug: string;
	port: number;
	invite: () => Promise<Invitation>;
	http: (
		path: string,
		body?: object,
	) => Promise<{ status: number; text: string }>;
}) {
	const { origin, port } = input;
	const sockets: WebSocket[] = [];
	const storage: Record<string, string> = {};
	const browser = new EventTarget();
	const document = Object.assign(new EventTarget(), {
		visibilityState: "visible",
	});
	const fetcher = globalThis.fetch;
	let transient = true;
	const token = await input.invite();
	const target = token.origin;
	vi.stubGlobal("window", browser);
	vi.stubGlobal("document", document);
	vi.stubGlobal("location", new URL(origin));
	Object.setPrototypeOf(storage, {
		getItem: (key: string) => storage[key] ?? null,
		setItem: (key: string, value: string) => {
			storage[key] = value;
		},
		removeItem: (key: string) => {
			delete storage[key];
		},
	});
	vi.stubGlobal("localStorage", storage);
	vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
		if (!String(url).startsWith(`${target}/environment/`))
			return fetcher(url, options);
		if (transient && url.endsWith("/ticket")) {
			transient = false;
			return new Response(null, { status: 503 });
		}
		const reply = await input.http(
			new URL(url).pathname,
			options.body instanceof URLSearchParams
				? Object.fromEntries(options.body)
				: typeof options.body === "string"
					? JSON.parse(options.body)
					: undefined,
		);
		return new Response(reply.text, { status: reply.status });
	});
	vi.stubGlobal(
		"WebSocket",
		class extends WebSocket {
			constructor(url: string, offers: string[]) {
				super(`ws://127.0.0.1:${port}${new URL(url).pathname}`, offers, {
					headers: {
						host: new URL(target).host,
						origin,
						"x-forwarded-proto": "https",
					},
				});
				sockets.push(this);
			}
		},
	);
	const pair = async (invitation: Invitation) => {
		proposeInvitation(invitationLink(origin, invitation));
		expect(pairing.pending).toBeTruthy();
		await acceptInvitation();
		expect(pairing.error).toBe("");
		const machine = machines.get(invitation.environmentId);
		if (!machine) throw new Error("No paired profile");
		return machine;
	};
	const online = async (machine: { readonly phase: string } | undefined) => {
		// test-waits-allow polling: Online requires both independently scheduled RPC feeds. Neither socket open nor the last wire frame means the reactive state has been applied.
		await expect.poll(() => machine?.phase).toBe("Online");
	};
	let stop = watchMachines();
	try {
		const first = await pair(token);
		await online(first);
		const { slug } = input;
		const html = "a".repeat(64);
		const text = "b".repeat(64);
		await expect(
			openViewer(first, BrowserTabId.make("tab-one"), "full"),
		).rejects.toMatchObject({ name: "NotAllowedError" });
		await expect(attachmentUrl(first, slug, html, true)).rejects.toMatchObject({
			name: "NotSupportedError",
		});
		const download = await attachmentUrl(first, slug, text, false);
		expect(await (await fetch(download.url)).text()).toBe("test");
		const dom = new JSDOM("<body><iframe></iframe></body>");
		const frame = dom.window.document.querySelector("iframe");
		if (!frame) throw new Error("Missing proof frame");
		const submit = vi
			.spyOn(dom.window.HTMLFormElement.prototype, "submit")
			.mockImplementation(() => {});
		vi.stubGlobal("document", dom.window.document);
		try {
			for (const hash of [html, text]) {
				const release = await navigatePage(first, frame, slug, hash);
				const form = submit.mock.instances.at(-1);
				if (!(form instanceof dom.window.HTMLFormElement))
					throw new Error("Missing Page form");
				const ticket = form.querySelector("input")?.value;
				expect(form.target).toBe(frame.name);
				const page = await input.http(new URL(form.action).pathname, {
					ticket,
				});
				expect(page.status).toBe(hash === html ? 200 : 404);
				release();
			}
		} finally {
			vi.stubGlobal("document", document);
			dom.window.close();
		}
		// A replayed invitation must not displace the current lifetime.
		proposeInvitation(invitationLink(origin, token));
		await acceptInvitation();
		expect(pairing.error).toBeTruthy();
		first.rename("B");
		browser.dispatchEvent(
			Object.assign(new Event("storage"), {
				key: `conduit.machine.${first.id}`,
			}),
		);
		expect(first.profile.name).toBe("B");
		document.dispatchEvent(new Event("visibilitychange"));
		expect(machines.get(first.id)).toBe(first);
		stop?.();
		expect(first.lifetime.signal.aborted).toBe(true);
		await expect(fetch(download.url)).rejects.toThrow();
		expect(() => first.signal).toThrow("Machine unavailable");
		stop = watchMachines();
		const restored = machines.get(first.id);
		expect(restored?.profile.name).toBe("B");
		await online(restored);
		for (const ws of sockets) ws.close();
		const second = await pair(await input.invite());
		expect(restored?.lifetime.signal.aborted).toBe(true);
		await online(second);
		first.forget();
		expect(machines.get(first.id)).toBe(second);
		second.forget();
		expect(machines.size).toBe(0);
		browser.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
		expect(Object.keys(storage)).toHaveLength(0);
		const ahead = new HostClock(),
			behind = new HostClock();
		let release!: () => void;
		const late = ahead.measure(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ now: 0 });
				}),
		);
		await ahead.measure(async () => ({ now: Date.now() + 3600000 }));
		await behind.measure(async () => ({ now: Date.now() - 3600000 }));
		release();
		await late;
		expect(ahead.now - behind.now).toBeGreaterThan(7199000);
	} finally {
		stop?.();
		await disposeRuntime();
		for (const ws of sockets) ws.terminate();
		vi.unstubAllGlobals();
	}
}
