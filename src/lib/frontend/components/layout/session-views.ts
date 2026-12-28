import { type Component, tick } from "svelte";
import type { BrowserOpenTarget } from "../../../contracts/browser.js";
import {
	minimisedPlayers,
	selectBrowserTab,
	sessionBrowserTabs,
} from "../../stores/browser-tabs.svelte.js";
import {
	routeMachine,
	unavailableEnvironment,
} from "../../stores/router.svelte.js";
import {
	findSession,
	isSessionPreparing,
	sessionState,
} from "../../stores/session.svelte.js";
import {
	type RightPaneView,
	sessionViewState,
	setRightPaneView,
} from "../../stores/session-view.svelte.js";
import { closePanel, terminalState } from "../../stores/terminal.svelte.js";
import { toastFailure } from "../../transport/rpc-errors.js";
import { rpc } from "../../transport/ws-rpc-client.js";
import { toggleTerminal } from "./chrome-actions.js";

export type SessionView = {
	id: "chat" | "terminal" | "diff" | "files" | "servers" | "browser";
	label: string;
	/** The rail tooltip, when it says more than the label. */
	title?: () => string;
	icon: string;
	badge?: () => number | undefined;
	shortcut: number;
	disabled?: () => boolean;
	/** A hidden view leaves the rail, the phone view cards and its shortcut. */
	hidden?: () => boolean;
	loadPane?: () => Promise<{
		default: Component<{
			pane?: boolean;
			onClose?: () => void;
			visible?: boolean;
		}>;
	}>;
	isOn: () => boolean;
	select: () => void;
};

const remoteRoute = () => Boolean(routeMachine() || unavailableEnvironment());
const currentPreparing = () =>
	isSessionPreparing(findSession(sessionState.currentId ?? ""));

const browserView: SessionView = {
	id: "browser",
	label: "Browser",
	icon: "compass",
	shortcut: 6,
	hidden: () => sessionBrowserTabs(sessionState.currentId).length === 0,
	loadPane: () => import("../browser/BrowserView.svelte"),
	isOn: () =>
		sessionViewState.rightPaneView === "browser" &&
		(!sessionViewState.compact || !terminalState.panelOpen),
	select: () => {
		minimisedPlayers.delete(sessionState.currentId ?? "");
		selectPane("browser");
	},
};

/** Phones show one view at a time. Desktop keeps chat visible and toggles
 *  side views independently, so `isOn` and `select` branch on `compact`. */
export const sessionViews: readonly SessionView[] = [
	{
		id: "chat",
		label: "Chat",
		icon: "message-square",
		shortcut: 1,
		isOn: () =>
			!sessionViewState.compact ||
			(!terminalState.panelOpen && sessionViewState.rightPaneView === "closed"),
		select: () => {
			if (sessionViewState.compact) {
				closePanel();
				setRightPaneView("closed");
				return;
			}
			// A Files pane forced wide by a narrow window stays expanded anyway.
			sessionViewState.rightPaneExpanded = false;
			// Chat is inert while the pane is expanded, so focus after it renders.
			void tick().then(() => document.getElementById("input")?.focus());
		},
	},
	{
		id: "terminal",
		hidden: () => remoteRoute() && !routeMachine()?.rights?.interactive,
		label: "Terminal",
		icon: "terminal",
		shortcut: 2,
		badge: () => terminalState.unreadPtyIds.size || undefined,
		disabled: currentPreparing,
		isOn: () => terminalState.panelOpen,
		// A desktop Browser steps aside for the Terminal and floats in the player.
		select: () => {
			if (
				sessionViewState.compact ||
				sessionViewState.rightPaneView === "browser"
			) {
				setRightPaneView("closed");
				if (terminalState.panelOpen) return;
			}
			toggleTerminal();
		},
	},
	{
		id: "diff",
		hidden: () => remoteRoute() && !routeMachine()?.rights?.interactive,
		label: "Diff",
		icon: "code",
		shortcut: 3,
		loadPane: () => import("../diff/SessionDiff.svelte"),
		disabled: currentPreparing,
		isOn: () =>
			sessionViewState.rightPaneView === "diff" &&
			(!sessionViewState.compact || !terminalState.panelOpen),
		select: () => selectPane("diff"),
	},
	{
		id: "files",
		hidden: () => remoteRoute() && !routeMachine()?.rights?.interactive,
		label: "Files",
		icon: "folder-tree",
		shortcut: 4,
		loadPane: () => import("../file/SidebarFilePanel.svelte"),
		isOn: () =>
			sessionViewState.rightPaneView === "files" &&
			(!sessionViewState.compact || !terminalState.panelOpen),
		select: () => selectPane("files"),
	},
	{
		id: "servers",
		label: "Servers",
		title: () => `Servers · ${currentServers().length} running`,
		icon: "globe",
		shortcut: 5,
		badge: () => currentServers().length || undefined,
		hidden: () =>
			(remoteRoute() && !routeMachine()?.rights?.interactive) ||
			currentServers().length === 0,
		loadPane: () => import("../session/SessionServers.svelte"),
		isOn: () =>
			sessionViewState.rightPaneView === "servers" &&
			(!sessionViewState.compact || !terminalState.panelOpen),
		select: () => selectPane("servers"),
	},
	browserView,
];

/** Shows the Browser view: the right pane on desktop, the full view on the phone. */
export function showBrowserView(): void {
	if (!browserView.isOn()) browserView.select();
}

/** Opens a tab you drive in conduit's browser, then shows it if its session is still open. */
function openBrowserTab(sessionId: string, target: BrowserOpenTarget): void {
	rpc("OpenBrowserTab", { sessionId, target })
		.then(({ tabId }) => {
			selectBrowserTab(sessionId, tabId);
			if (sessionState.currentId === sessionId) showBrowserView();
		})
		.catch(toastFailure("Could not open the tab"));
}

/** Opens one of the session's servers, by its port, in a tab you drive. */
export function openServerTab(sessionId: string, port: number): void {
	openBrowserTab(sessionId, { _tag: "server", port });
}

/** Opens a link, as written, in a tab you drive. */
export function openLinkTab(sessionId: string, url: string): void {
	openBrowserTab(sessionId, { _tag: "url", url });
}

/** The open session's live dev servers, as the daemon's PortWatcher last saw them. */
export function currentServers() {
	return findSession(sessionState.currentId ?? "")?.servers ?? [];
}

function selectPane(view: Exclude<RightPaneView, "closed">): void {
	if (sessionViewState.compact) closePanel();
	setRightPaneView(
		!sessionViewState.compact && sessionViewState.rightPaneView === view
			? "closed"
			: view,
	);
}

export function viewShortcutHint(view: SessionView): string {
	return `⌥${view.shortcut}`;
}

export function matchSessionViewShortcut(
	event: Pick<
		KeyboardEvent,
		"code" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "repeat"
	>,
): SessionView | undefined {
	if (
		!event.altKey ||
		event.ctrlKey ||
		event.metaKey ||
		event.shiftKey ||
		event.repeat
	)
		return undefined;
	return sessionViews.find(
		(view) => event.code === `Digit${view.shortcut}` && !view.hidden?.(),
	);
}

export function activeSessionView(): string {
	if (terminalState.panelOpen) return "terminal";
	if (sessionViewState.rightPaneView !== "closed")
		return sessionViewState.rightPaneView;
	return "chat";
}
