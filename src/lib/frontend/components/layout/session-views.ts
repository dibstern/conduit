import { type Component, tick } from "svelte";
import { sessionBrowserTabs } from "../../stores/browser-tabs.svelte.js";
import { findSession, sessionState } from "../../stores/session.svelte.js";
import {
	type RightPaneView,
	sessionViewState,
	setRightPaneView,
} from "../../stores/session-view.svelte.js";
import { closePanel, terminalState } from "../../stores/terminal.svelte.js";
import { toggleTerminal } from "./chrome-actions.js";

export type SessionView = {
	id: "chat" | "terminal" | "diff" | "files" | "servers" | "browser";
	label: string;
	/** The rail tooltip, when it says more than the label. */
	title?: () => string;
	icon: string;
	badge?: () => number | undefined;
	shortcut: number;
	disabled?: boolean;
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
		label: "Terminal",
		icon: "terminal",
		shortcut: 2,
		badge: () => terminalState.unreadPtyIds.size || undefined,
		isOn: () => terminalState.panelOpen,
		select: () => {
			if (sessionViewState.compact) {
				setRightPaneView("closed");
				if (terminalState.panelOpen) return;
			}
			toggleTerminal();
		},
	},
	{
		id: "diff",
		label: "Diff",
		icon: "code",
		shortcut: 3,
		loadPane: () => import("../diff/SessionDiff.svelte"),
		isOn: () =>
			sessionViewState.rightPaneView === "diff" &&
			(!sessionViewState.compact || !terminalState.panelOpen),
		select: () => selectPane("diff"),
	},
	{
		id: "files",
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
		hidden: () => currentServers().length === 0,
		loadPane: () => import("../session/SessionServers.svelte"),
		isOn: () =>
			sessionViewState.rightPaneView === "servers" &&
			(!sessionViewState.compact || !terminalState.panelOpen),
		select: () => selectPane("servers"),
	},
	{
		id: "browser",
		label: "Browser",
		icon: "compass",
		shortcut: 6,
		// The phone's Browser is the mini-player, not a pane.
		hidden: () =>
			sessionViewState.compact ||
			sessionBrowserTabs(sessionState.currentId).length === 0,
		loadPane: () => import("../browser/BrowserView.svelte"),
		isOn: () => sessionViewState.rightPaneView === "browser",
		select: () => selectPane("browser"),
	},
];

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
