// Pins the session bar's global actions: the settings:open event detail, the
// account a new terminal uses, and when opening the terminal asks for a tab.

import { beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({
	route: { page: "chat", sessionId: "s1" } as {
		page: string;
		sessionId?: string;
		draft?: boolean;
	},
	sessionId: "s1" as string | null,
	project: "conduit" as string | undefined,
	terminal: { panelOpen: false, tabs: new Map<string, unknown>() },
	canCreate: true,
	rpc: vi.fn(),
	failCreateTab: vi.fn(),
	composerAccountId: vi.fn(),
}));

vi.mock("../../../src/lib/frontend/stores/router.svelte.js", () => ({
	getCurrentRoute: () => world.route,
	getCurrentSessionId: () => world.sessionId,
}));
vi.mock("../../../src/lib/frontend/stores/selection.svelte.js", () => ({
	selection: {
		get scope() {
			return world.project === undefined ? null : { project: world.project };
		},
	},
}));
vi.mock("../../../src/lib/frontend/stores/session.svelte.js", () => ({
	getActiveSession: () => ({ id: "active" }),
}));
vi.mock("../../../src/lib/frontend/stores/usage.svelte.js", () => ({
	composerAccountId: world.composerAccountId,
}));
vi.mock("../../../src/lib/frontend/stores/client-identity.js", () => ({
	getBrowserClientId: () => "browser-1",
}));
vi.mock("../../../src/lib/frontend/stores/terminal.svelte.js", () => ({
	terminalState: world.terminal,
	togglePanel: () => {
		world.terminal.panelOpen = !world.terminal.panelOpen;
	},
	beginCreateTab: () => world.canCreate,
	failCreateTab: world.failCreateTab,
}));
vi.mock("../../../src/lib/frontend/transport/ws-rpc-client.js", () => ({
	rpc: world.rpc,
}));

const { openSettings, terminalAccountId, toggleTerminal } = await import(
	"../../../src/lib/frontend/components/layout/chrome-actions.js"
);

function settingsDetails(open: () => void): unknown[] {
	const details: unknown[] = [];
	const listener = (event: CustomEvent) => {
		details.push(event.detail);
	};
	window.addEventListener("settings:open", listener);
	open();
	window.removeEventListener("settings:open", listener);
	return details;
}

beforeEach(() => {
	world.route = { page: "chat", sessionId: "s1" };
	world.sessionId = "s1";
	world.project = "conduit";
	world.terminal.panelOpen = false;
	world.terminal.tabs.clear();
	world.canCreate = true;
	world.rpc.mockReset().mockResolvedValue(undefined);
	world.failCreateTab.mockReset();
	world.composerAccountId.mockReset().mockReturnValue("acct-1");
});

describe("openSettings", () => {
	it("sends no section for a generic open, the section alone, or the section and anchor", () => {
		expect(settingsDetails(() => openSettings())).toEqual([null]);
		expect(settingsDetails(() => openSettings("models"))).toEqual([
			{ section: "models" },
		]);
		expect(
			settingsDetails(() => openSettings("providers", "instances")),
		).toEqual([{ section: "providers", anchor: "instances" }]);
	});
});

describe("terminalAccountId", () => {
	it("uses the composer account for a chat session or draft", () => {
		expect(terminalAccountId()).toBe("acct-1");
		expect(world.composerAccountId).toHaveBeenCalledWith({ id: "active" });
		world.sessionId = null;
		world.route = { page: "chat", draft: true };
		expect(terminalAccountId()).toBe("acct-1");
	});

	it("leaves the account to the server elsewhere", () => {
		world.sessionId = null;
		world.route = { page: "chat" };
		expect(terminalAccountId()).toBeUndefined();
		world.route = { page: "dashboard" };
		expect(terminalAccountId()).toBeUndefined();
		expect(world.composerAccountId).not.toHaveBeenCalled();
	});
});

describe("toggleTerminal", () => {
	it("closes an open panel without asking for a tab", () => {
		world.terminal.panelOpen = true;
		toggleTerminal();
		expect(world.terminal.panelOpen).toBe(false);
		expect(world.rpc).not.toHaveBeenCalled();
	});

	it("opens a panel that already has tabs without asking for one", () => {
		world.terminal.tabs.set("t1", {});
		toggleTerminal();
		expect(world.terminal.panelOpen).toBe(true);
		expect(world.rpc).not.toHaveBeenCalled();
	});

	it("asks for a session tab with the composer account", () => {
		toggleTerminal();
		expect(world.terminal.panelOpen).toBe(true);
		expect(world.rpc).toHaveBeenCalledWith("CreatePty", {
			sessionId: "s1",
			originId: "browser-1",
			accountId: "acct-1",
		});
	});

	it("asks for a project tab with the server's account outside a session", () => {
		world.sessionId = null;
		world.route = { page: "dashboard" };
		toggleTerminal();
		expect(world.rpc).toHaveBeenCalledWith("CreatePty", {
			projectSlug: "conduit",
			originId: "browser-1",
		});
	});

	it("asks for nothing without a project or when a tab can't start", () => {
		world.project = undefined;
		toggleTerminal();
		world.terminal.panelOpen = false;
		world.project = "conduit";
		world.canCreate = false;
		toggleTerminal();
		expect(world.rpc).not.toHaveBeenCalled();
	});

	it("fails the pending tab when the server refuses it", async () => {
		const refused = Promise.reject(new Error("no shell"));
		world.rpc.mockReturnValue(refused);
		toggleTerminal();
		// toggleTerminal's handler was attached first, so it has run by now.
		await refused.catch(() => undefined);
		expect(world.failCreateTab).toHaveBeenCalledOnce();
		expect(world.failCreateTab).toHaveBeenCalledWith(
			"Failed to create terminal",
		);
	});
});
