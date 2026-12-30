// Feed the actual client and daemon through loopback in one process. The
// browser harness separately proves real origin, cookie and TLS behavior.
// Exercise two consumers, replacement during reconnect, stale callbacks,
// profile persistence and transient failure before a successful retry.
import { Effect, Stream } from "effect";
import { JSDOM } from "jsdom";
import { expect, vi } from "vitest";
import WebSocket from "ws";
import { BrowserTabId } from "../../../src/lib/contracts/browser.js";
import { HostClock } from "../../../src/lib/frontend/stores/clock.svelte.js";
import {
	familyChange,
	scopedId,
} from "../../../src/lib/frontend/stores/environment-session.svelte.js";
import {
	applyDirectory,
	fileTreeState,
} from "../../../src/lib/frontend/stores/file-tree.svelte.js";
import {
	noteSessionChanged,
	sessionViewState,
	setRightPaneView,
} from "../../../src/lib/frontend/stores/session-view.svelte.js";
import {
	getScrollback,
	renameTab,
	terminalState,
	viewPtys,
} from "../../../src/lib/frontend/stores/terminal.svelte.js";
import {
	attachmentUrl,
	navigatePage,
	openViewer,
	remoteResource,
	watchImage,
	watchPage,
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
import { rpc } from "../../../src/lib/frontend/transport/ws-rpc-client.js";
import { actOnReaderMessage } from "../../../src/lib/frontend/utils/page-frame.js";

async function verifyTerminal(projectSlug: string) {
	viewPtys(projectSlug);
	try {
		await rpc("CreatePty", { projectSlug, originId: "fixture" });
		// test-waits-allow polling: PTY output, snapshot and mutation acknowledgments are independent.
		await expect.poll(() => terminalState.activeTabId).toBeTruthy();
		const ptyId = terminalState.activeTabId;
		if (!ptyId) throw new Error("No PTY");
		renameTab(ptyId, "paired");
		await rpc("PtyInput", {
			projectSlug,
			ptyId,
			data: "echo 'terminal-proof'\r",
		});
		viewPtys(null);
		expect(terminalState.tabs.size).toBe(0);
		viewPtys(projectSlug);
		// test-waits-allow polling: Reattachment may receive output either in the initial snapshot or as a live delta.
		await expect
			.poll(() => getScrollback(ptyId).join(""))
			.toContain("terminal-proof");
		expect(terminalState.tabs.get(ptyId)?.title).toBe("paired");
		await rpc("ClosePty", { projectSlug, ptyId });
	} finally {
		viewPtys(null);
	}
}
export async function verifyShell(input: {
	origin: string;
	slug: string;
	port: number;
	invite: (
		interactive?: boolean,
		administrative?: boolean,
	) => Promise<Invitation>;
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
		const sessionId = scopedId(first.profile, "missing");
		const projectSlug = scopedId(first.profile, slug);
		const pairedRoot = scopedId(first.profile, "paired-root");
		const { EnvironmentSearch } = await import(
			"../../../src/lib/frontend/stores/environment-search.svelte.js"
		);
		const { getSessionScopeLabel, getSessionScope, setSessionScope } =
			await import("../../../src/lib/frontend/stores/session-scope.js");
		const { routerState } = await import(
			"../../../src/lib/frontend/stores/router.svelte.js"
		);
		Object.assign(browser, { history: { pushState: vi.fn() } });
		setSessionScope(projectSlug);
		expect(routerState.search).not.toContain(first.profile.grantId);
		expect(getSessionScope()).toBe(projectSlug);
		expect(getSessionScopeLabel(projectSlug)).toMatch(/^b · /);
		setSessionScope(null);
		expect(getSessionScopeLabel(null)).toBe("All projects");
		expect(getSessionScopeLabel(slug)).toBe(slug);
		const { getRemoteSessions, getRemoteSettledCount, sessionComputer } =
			await import(
				"../../../src/lib/frontend/stores/remote-sessions.svelte.js"
			);
		const { sidebarSearch } = await import(
			"../../../src/lib/frontend/stores/environment-search.svelte.js"
		);
		const { getSessionCommands } = await import(
			"../../../src/lib/frontend/components/session/session-commands.js"
		);
		const { setSessionStatusFilter } = await import(
			"../../../src/lib/frontend/stores/session-scope.js"
		);
		expect(sessionComputer("paired-root")).toBeUndefined();
		expect(sessionComputer(pairedRoot)).toMatchObject({
			name: "b",
			access: "read-only",
		});
		const { viewedCursor, localCursor, openCursorLogin } = await import(
			"../../../src/lib/frontend/stores/cursor-auth.svelte.js"
		);
		expect(viewedCursor()).toBe(localCursor);
		routerState.search = `?env=${first.id}`;
		expect(viewedCursor()).toBeUndefined();
		const { openTask, taskDrawer } = await import(
			"../../../src/lib/frontend/components/session/background-tasks.svelte.js"
		);
		routerState.path = "/s/paired-root";
		const child = { id: "task", sessionId: "child", description: "Child" };
		const compact = sessionViewState.compact;
		sessionViewState.compact = false;
		openTask(child);
		expect(taskDrawer.task?.sessionId).toBe(scopedId(first.profile, "child"));
		taskDrawer.task = null;
		sessionViewState.compact = true;
		openTask(child);
		expect(routerState.path).toBe("/s/child");
		expect(routerState.search).toBe("?env=" + first.id);
		sessionViewState.compact = compact;
		routerState.path = "/";
		openCursorLogin("missing");
		expect(localCursor.cursorAuth.current).toBeUndefined();
		routerState.search = "";
		const { triggerNotifications } = await import(
			"../../../src/lib/frontend/stores/ws-notifications.js"
		);
		const { uiState, dismissToast } = await import(
			"../../../src/lib/frontend/stores/ui.svelte.js"
		);
		vi.stubGlobal("navigator", {
			locks: {
				request: (_key: string, deliver: () => Promise<void>) => deliver(),
			},
		});
		const notice = {
			type: "done",
			code: 0,
			sessionId: pairedRoot,
			alertId: "duplicate",
		} as const;
		await triggerNotifications(notice);
		const delivered = uiState.toasts.at(-1);
		expect(delivered?.title).toContain(first.profile.name);
		await triggerNotifications(notice);
		expect(uiState.toasts.at(-1)?.id).toBe(delivered?.id);
		await delivered?.actions[0]?.run?.();
		expect(routerState.search).toContain(first.id);
		routerState.search = "";
		routerState.path = "/";
		if (delivered) dismissToast(delivered.id);
		document.visibilityState = "hidden";
		vi.stubGlobal("Notification", { permission: "granted" });
		const showNotification = vi.fn().mockResolvedValue(undefined);
		Object.assign(navigator, {
			serviceWorker: { getRegistration: async () => ({ showNotification }) },
		});
		await triggerNotifications({ ...notice, alertId: "while hidden" });
		expect(showNotification).toHaveBeenCalledOnce();
		expect(showNotification.mock.calls[0]?.[1].data).toMatchObject({
			environmentId: first.id,
			sessionId: "paired-root",
		});
		document.visibilityState = "visible";
		for (const key of Object.keys(storage))
			if (key.startsWith("conduit-alert:")) delete storage[key];
		const deep = new EnvironmentSearch();
		const archive = new EnvironmentSearch();
		const list = new EnvironmentSearch();
		const remote = {
			kind: "search",
			roots: true,
			limit: 1,
			query: "",
			scope: projectSlug,
			includeArchived: false,
		} as const;
		const both = { ...remote, scope: null, query: "paired" };
		const pending = deep.start({ ...remote, query: "stale" });
		await Promise.all([
			pending,
			deep.start(remote),
			archive.start({ kind: "archive" }),
			list.start(both),
		]);
		expect(deep.groups).toHaveLength(1);
		expect(deep.failures).toHaveLength(0);
		expect(deep.hits.map((r) => r.id)).toContain(pairedRoot);
		expect(archive.group(first)?.failure).toBeUndefined();
		expect(list.group(first)?.failure).toBeUndefined();
		expect(list.local?.failure).toBeDefined();
		await list.local?.fetch();
		await list.next();
		expect(list.group(first)?.label).toBeTruthy();
		expect(list.loading).toBe(false);
		expect(list.hasMore).toBe(false);
		list.remove(pairedRoot);
		expect(list.hits).toHaveLength(0);
		deep.clear();
		await deep.start({ ...remote, scope: "~unknown" });
		expect(deep.groups).toHaveLength(0);
		await deep.start({ ...remote, scope: slug, includeArchived: true });
		expect(deep.groups).toHaveLength(1);
		expect(deep.group(first)).toBeUndefined();
		deep.clear();
		// The family is queryable even without a row in the cached root list.
		expect(first.onlineRow("missing")).toBeUndefined();
		await expect(
			rpc("ResolveSession", { sessionId: pairedRoot }),
		).resolves.toEqual({ projectSlug });
		const { subscriptions } = await first.forProject(slug);
		const family = await subscriptions
			.family({ sessionId: "paired-root" })
			.pipe(
				Stream.map((change) => familyChange(projectSlug, change)),
				Stream.take(2),
				Stream.runCollect,
				Effect.timeout("10 seconds"),
				Effect.runPromise,
			);
		expect(family).toMatchObject([
			{ _tag: "snapshot", rows: [{ id: pairedRoot }] },
			{ _tag: "synchronized" },
		]);
		await expect(rpc("ResolveSession", { sessionId })).rejects.toMatchObject({
			code: "unknown-session",
		});
		await expect(
			rpc("SyncInputDraft", {
				projectSlug,
				key: { draft: scopedId(first.profile, "draft") },
				text: "denied",
				originId: "test",
			}),
		).rejects.toBeDefined();
		const html = "a".repeat(64);
		const resource = remoteResource(projectSlug, html);
		if (!resource) throw new Error("Remote project lost its grant");
		noteSessionChanged(pairedRoot);
		expect(sessionViewState.rightPaneView).toBe("closed");
		let stopImage: (() => void) | undefined;
		await new Promise<void>((resolve, reject) => {
			stopImage = watchImage(
				resource,
				() => reject(new Error("HTML was displayed")),
				resolve,
			);
		});
		stopImage?.();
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
			const open = vi.fn();
			Object.assign(browser, { open });
			vi.stubGlobal("navigator", { userActivation: { isActive: true } });
			frame.focus();
			const link = (url: string, id: string) =>
				actOnReaderMessage(
					frame,
					{ method: "ui/open-link", params: { url } },
					{ sessionId: id, onEscape: vi.fn(), imageOpener: null },
				);
			link("http://localhost:8912", pairedRoot);
			expect(open).not.toHaveBeenCalled();
			link("https://example.org", "local");
			expect(open).toHaveBeenCalledOnce();
			const inspected = vi.fn();
			const stopPage = watchPage(
				frame,
				{ project: projectSlug, hash: text },
				"dark",
				() => false,
				inspected,
			);
			// test-waits-allow polling: A form POST is initiated only after the paired daemon issues its ticket.
			await expect.poll(() => submit.mock.calls.length).toBe(1);
			frame.dispatchEvent(new dom.window.Event("load"));
			// test-waits-allow polling: The opaque frame has no error event. The separate diagnostic POST reports asynchronously.
			await expect
				.poll(() => inspected.mock.calls[0]?.[0])
				.toMatch(/could not load/);
			stopPage?.();
			const late = vi.fn();
			const cancel = watchPage(frame, resource, "light", () => false, late);
			cancel?.();
			const ready = watchPage(frame, resource, "light", () => true, late);
			// test-waits-allow polling: A cancelled ticket must not submit alongside the replacement form.
			await expect.poll(() => submit.mock.calls.length).toBe(2);
			frame.dispatchEvent(new dom.window.Event("load"));
			ready?.();
			expect(late).not.toHaveBeenCalled();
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
		// Replacing this profile must retire only its credential, even with
		// another browser on the same app origin.
		const other = JSON.parse(
			(await input.http("/environment/exchange", await input.invite())).text,
		);
		const issue = async (credential: string | undefined) =>
			(
				await input.http("/environment/ticket", {
					environmentId: first.id,
					credential,
					purpose: "rpc",
				})
			).status;
		const previous = storage["conduit.grant." + first.profile.grantId];
		expect(await issue(previous)).toBe(200);
		const second = await pair(await input.invite(true, true));
		expect(await issue(previous)).toBe(403);
		expect(await issue(other.credential)).toBe(200);
		expect(restored?.lifetime.signal.aborted).toBe(true);
		await online(second);
		const { selection } = await import(
			"../../../src/lib/frontend/stores/selection.svelte.js"
		);
		selection.open(pairedRoot);
		expect(routerState.search).not.toContain(first.id);
		// test-waits-allow polling: Account snapshots arrive independently of shell synchronization.
		await expect.poll(() => second.accounts).toBeDefined();
		await expect(
			rpc("SyncInputDraft", {
				key: { draft: scopedId(second.profile, "paired") },
				text: "owned",
				originId: "test",
				projectSlug: scopedId(second.profile, slug),
			}),
		).resolves.toBeDefined();
		await expect(rpc("ResolveSession", { sessionId })).rejects.toBeDefined();
		await expect(
			rpc("SyncInputDraft", {
				key: { session: sessionId },
				text: "stale",
				originId: "test",
				projectSlug: scopedId(second.profile, slug),
			}),
		).rejects.toBeDefined();
		const next = scopedId(second.profile, "paired-root");
		const nextSlug = scopedId(second.profile, slug);
		expect(sessionComputer(next)?.access).toBe("interactive");
		expect(getRemoteSettledCount()).toEqual({ count: 0, exact: true });
		await rpc("SetSessionSettled", {
			sessionId: next,
			settled: true,
		});
		const settledRow = () =>
			getRemoteSessions().find((row) => row.id === next && row.settledAt);
		// test-waits-allow polling: The row arrives on the shell feed, independently of the reply.
		await expect.poll(settledRow).toBeDefined();
		const row = settledRow();
		if (!row) throw new Error("The settled session left the list");
		const menu = (session: typeof row) =>
			getSessionCommands(
				session,
				Date.now(),
				{ rename: vi.fn() },
				"center",
			).map((command) => command.testId);
		expect(menu(row)).toContain("session-ctx-unsettle");
		expect(menu(row)).not.toContain("session-ctx-rename");
		// An id from the replaced pairing no longer reaches the computer.
		expect(menu({ ...row, id: pairedRoot })).toEqual([]);
		const settledIn = (scope: string | null) => {
			setSessionScope(scope);
			return getRemoteSettledCount();
		};
		const search = {
			kind: "search",
			query: "owned",
			roots: true,
			limit: 30,
			includeArchived: false,
			scope: null,
		} as const;
		for (const searching of [false, true]) {
			if (searching) await sidebarSearch.start(search);
			expect(settledIn(null)).toEqual({ count: 1, exact: true });
			expect(settledIn(nextSlug)).toEqual({ count: 1, exact: true });
			expect(settledIn(slug)).toEqual({ count: 0, exact: true });
			setSessionScope(null);
			expect(getRemoteSessions().map(({ id }) => id)).toContain(next);
		}
		setSessionStatusFilter("needs-you");
		expect(getRemoteSettledCount()).toEqual({ count: 0, exact: true });
		setSessionStatusFilter(null);
		sidebarSearch.clear();
		noteSessionChanged(next);
		setRightPaneView("files");
		noteSessionChanged(null);
		noteSessionChanged(next);
		expect(sessionViewState.rightPaneView).toBe("files");
		applyDirectory(".", [
			{ type: "file", name: "b" },
			{ type: "directory", name: "a" },
			{ type: "file", name: "a" },
		]);
		expect(fileTreeState.browserCache.get(".")?.map((x) => x.type)).toEqual([
			"directory",
			"file",
			"file",
		]);
		const missing = vi.fn();
		watchImage(resource, vi.fn(), missing);
		watchPage(frame, resource, "dark", () => false, missing);
		expect(missing).toHaveBeenCalledTimes(2);
		await verifyTerminal(scopedId(second.profile, slug));
		const { settingsTarget } = await import(
			"../../../src/lib/frontend/stores/settings-target.svelte.js"
		);
		const local = settingsTarget();
		const pane = settingsTarget(second);
		const releaseSettings = second.settings.acquire(second);
		const close = pane.observe();
		try {
			// test-waits-allow polling: settings and page feeds are independent of RPC completion.
			await expect.poll(() => pane.daemonSettings.settings).not.toBeNull();
			// test-waits-allow polling: browser installer status arrives on its own subscription.
			await expect.poll(() => pane.pageTools.settings).not.toBeNull();
			expect(local.daemonSettings).not.toBe(pane.daemonSettings);
			expect(local.usageState).not.toBe(pane.usageState);
			expect(pane.getCachedInstances().length).toEqual(
				second.accounts?.instances.length,
			);
			for (const item of pane.getCachedInstances())
				pane.getInstanceTraits(item.id);
			pane.orderedSettingsUsageAccounts();
			expect(pane.getInstanceTraits("missing")).toBeUndefined();
			expect(local.getDriverTraits("claude")).toBeDefined();
			const { applyProjectSetting } = await import(
				"../../../src/lib/frontend/stores/project-settings.js"
			);
			const terminal = await pane.rpc("GetTerminalKeys", {});
			const originalRevision = local.terminal.terminalKeysRevision;
			applyProjectSetting(
				{ _tag: "terminalKeys", ...terminal },
				scopedId(second.profile, slug),
			);
			expect(pane.terminal.terminalKeysRevision).toBe(1);
			expect(local.terminal.terminalKeysRevision).toBe(originalRevision);
			pane.scans.beginProxyDetection();
			pane.scans.applyDetectProxyResponse(await pane.rpc("DetectProxy", {}));
			expect(pane.scans.getProxyDetection()).not.toBeNull();
			pane.scans.beginScan();
			expect(pane.scans.isScanInFlight()).toBe(true);
			pane.scans.clearScanInFlight();
			await pane.server.loadServerStatus();
			await pane.server.loadServerStatus();
			await Promise.all([
				pane.server.refreshServerStatus(),
				pane.server.refreshServerStatus(),
			]);
			expect(pane.server.serverStatus.status?.port).toBe(port);
			expect(local.server.serverStatus.status).toBeNull();
			routerState.search = `?env=${second.id}`;
			expect(viewedCursor()).toBe(pane.auth);
			openCursorLogin("missing");
			await pane.auth.refreshCursorAuth("missing");
			expect(pane.auth.cursorAuthFor("missing").busy).toBe(false);
			routerState.search = "";
			const { auth } = pane;
			const account = auth.cursorAuthFor("missing");
			await Promise.all([
				auth.refreshCursorAuth("missing"),
				auth.refreshCursorAuth("missing"),
			]);
			const cancel = auth.changeCursorAuth("CancelCursorLogin", "missing");
			expect(account.busy).toBe(true);
			await auth.refreshCursorAuth("missing");
			await cancel;
			expect(account.busy).toBe(false);
			await auth.refreshCursorAuth(undefined);
			expect(auth.cursorAuth.accountId).toBeUndefined();
			expect(local.auth.cursorAuthFor("missing")).not.toBe(account);
		} finally {
			close?.();
			releaseSettings();
		}
		expect(second.settings.settings).toBeNull();
		first.forget();
		expect(machines.get(first.id)).toBe(second);
		second.forget();
		await delivered?.actions[0]?.run?.();
		expect(routerState.search).not.toContain(first.id);
		await triggerNotifications({ ...notice, alertId: "stale" });
		expect(
			uiState.toasts.some((toast) => toast.title === delivered?.title),
		).toBe(false);
		await pane.server.refreshServerStatus();
		expect(pane.server.serverStatus.error).toBeTruthy();
		expect(local.server.serverStatus.error).toBeNull();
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
