// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
	BrowserTabEntry,
	BrowserTabId,
} from "../../../src/lib/contracts/browser.js";
import { sessionViews } from "../../../src/lib/frontend/components/layout/session-views.js";
import {
	browserTabs,
	minimisedPlayers,
	receiveBrowserTabs,
	selectBrowserTab,
	selectedBrowserTab,
} from "../../../src/lib/frontend/stores/browser-tabs.svelte.js";
import { sessionViewState } from "../../../src/lib/frontend/stores/session-view.svelte.js";
import {
	closePanel,
	openPanel,
	terminalState,
} from "../../../src/lib/frontend/stores/terminal.svelte.js";
import { openSessionForSetup } from "../../../src/lib/frontend/stories/session-setup.js";

const tab = (
	tabId: string,
	sessionId: string,
	driver: "agent" | "user",
): BrowserTabEntry => ({
	tabId: tabId as BrowserTabId,
	projectSlug: "myapp",
	sessionId,
	visitId: null,
	url: `https://${tabId}.test/`,
	title: tabId,
	loading: false,
	crashed: false,
	driver,
	driverEpoch: 0,
	appearance: "page",
	viewport: { _tag: "fill" },
	yours: null,
	frameable: false,
});

const docs = tab("docs", "s1", "user");
const view = (id: string) => sessionViews.find((entry) => entry.id === id);

beforeEach(() => {
	openSessionForSetup("s1");
	sessionViewState.compact = false;
	sessionViewState.rightPaneView = "closed";
	closePanel();
	minimisedPlayers.clear();
	receiveBrowserTabs([docs]);
});

afterEach(() => {
	openSessionForSetup(null);
	browserTabs.tabs = [];
});

describe("a tab the agent opens", () => {
	it("shows in the player and comes back from minimised", () => {
		minimisedPlayers.add("s1");
		receiveBrowserTabs([docs, tab("checkout", "s1", "agent")]);
		expect(selectedBrowserTab("s1")?.tabId).toBe("checkout");
		expect(minimisedPlayers.has("s1")).toBe(false);
		expect(sessionViewState.rightPaneView).toBe("closed");
	});

	it("leaves a tab you open, and the session's other players, alone", () => {
		minimisedPlayers.add("s1");
		minimisedPlayers.add("s2");
		receiveBrowserTabs([
			docs,
			tab("mine", "s1", "user"),
			tab("x", "s2", "agent"),
		]);
		expect(selectedBrowserTab("s1")?.tabId).toBe("docs");
		expect(minimisedPlayers.has("s1")).toBe(true);
		expect(minimisedPlayers.has("s2")).toBe(false);
	});

	it("is picked once, not on every frame that lists it again", () => {
		const checkout = tab("checkout", "s1", "agent");
		receiveBrowserTabs([docs, checkout]);
		selectBrowserTab("s1", "docs");
		receiveBrowserTabs([docs, { ...checkout, loading: true }]);
		expect(selectedBrowserTab("s1")?.tabId).toBe("docs");
	});

	it("never swaps the tab under the Browser view you are looking at", () => {
		sessionViewState.rightPaneView = "browser";
		receiveBrowserTabs([docs, tab("checkout", "s1", "agent")]);
		expect(selectedBrowserTab("s1")?.tabId).toBe("docs");
		expect(sessionViewState.rightPaneView).toBe("browser");
	});
});

describe("the Browser view", () => {
	it("brings a minimised player's tab back", () => {
		minimisedPlayers.add("s1");
		view("browser")?.select();
		expect(minimisedPlayers.has("s1")).toBe(false);
		expect(sessionViewState.rightPaneView).toBe("browser");
	});

	it("steps aside on desktop when you choose Terminal", () => {
		sessionViewState.rightPaneView = "browser";
		view("terminal")?.select();
		expect(sessionViewState.rightPaneView).toBe("closed");
		expect(terminalState.panelOpen).toBe(true);
	});

	it("leaves Files beside a desktop Terminal", () => {
		sessionViewState.rightPaneView = "files";
		view("terminal")?.select();
		expect(sessionViewState.rightPaneView).toBe("files");
		expect(terminalState.panelOpen).toBe(true);
	});

	it("keeps an open desktop Terminal when the Browser steps aside", () => {
		openPanel();
		sessionViewState.rightPaneView = "browser";
		view("terminal")?.select();
		expect(sessionViewState.rightPaneView).toBe("closed");
		expect(terminalState.panelOpen).toBe(true);
	});
});
