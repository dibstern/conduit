// Global UI state: sidebar, modals, toasts, scroll, rewind, plan mode, banners.

import type { SessionWorktreeInspection } from "../../contracts/session-workspace.js";
import type { ProjectSetting } from "../transport/ws-rpc.js";
import type { BannerConfig, PanelId, Toast, ToastCard } from "../types.js";
import { generateUuid } from "../utils/format.js";

const SIDEBAR_STORAGE_KEY = "sidebar-collapsed";
const SETTLED_SHELF_STORAGE_KEY = "settled-shelf-open";
const SNOOZED_SHELF_STORAGE_KEY = "snoozed-shelf-open";
const DRAFTS_TRAY_STORAGE_KEY = "drafts-tray-open";
const USAGE_FOOTER_STORAGE_KEY = "usage-footer-collapsed";
const SIDEBAR_WIDTH_KEY = "sidebar-width";
const TERMINAL_SETTINGS_SEEN_KEY = "terminal-settings-seen";

type WorktreeConfirmChoice = {
	worktrees: readonly SessionWorktreeInspection[];
	removeWorktrees: boolean;
	onchange?: (removeWorktrees: boolean) => void;
};

type ConfirmContent = {
	title: string;
	itemTitles: readonly string[];
	consequences: readonly {
		kind: "move" | "servers" | "worktree";
		text: string;
	}[];
};

/** Safe localStorage.getItem that returns null in non-browser environments. */
function safeGetItem(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}
export const SIDEBAR_DEFAULT_WIDTH = 300;
export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 480;

export const uiState = $state({
	terminalSettingsSeen: safeGetItem(TERMINAL_SETTINGS_SEEN_KEY) === "true",
	// Sidebar
	sidebarCollapsed: safeGetItem(SIDEBAR_STORAGE_KEY) === "true",
	settledShelfOpen: safeGetItem(SETTLED_SHELF_STORAGE_KEY) === "true",
	snoozedShelfOpen: safeGetItem(SNOOZED_SHELF_STORAGE_KEY) === "true",
	sessionGroupsOpen: {
		pinned: safeGetItem("session-group-pinned-open") !== "false",
		running: safeGetItem("session-group-running-open") !== "false",
		idle: safeGetItem("session-group-idle-open") !== "false",
	},
	// Open unless the user closed it: drafts are their own unsent text.
	draftsTrayOpen: safeGetItem(DRAFTS_TRAY_STORAGE_KEY) !== "false",
	usageFooterCollapsed: safeGetItem(USAGE_FOOTER_STORAGE_KEY) === "true",
	// Cleanup and bulk settle share one row-selection mode, entered from either sidebar surface.
	selectMode: false,
	sidebarWidth: Number(safeGetItem(SIDEBAR_WIDTH_KEY)) || SIDEBAR_DEFAULT_WIDTH,

	// Toasts
	toasts: [] as Toast[],

	// Confirm dialog
	confirmDialog: null as {
		text?: string;
		title?: string;
		itemTitles?: ConfirmContent["itemTitles"];
		consequences?: ConfirmContent["consequences"];
		actionLabel: string;
		returnFocus?: () => HTMLElement | null;
		worktreeChoice?: WorktreeConfirmChoice;
		resolve: (result: boolean) => void;
	} | null,

	// Info panels
	openPanels: new Set<PanelId>(),

	// Banners
	banners: [] as BannerConfig[],
	/** Each OpenCode instance's lifecycle state, by instance id. */
	opencodeConnections: {} as Record<
		string,
		Extract<ProjectSetting, { _tag: "opencodeConnection" }>["status"]
	>,

	// Rewind mode
	rewindActive: false,
	rewindSelectedUuid: null as string | null,

	// Plan mode
	planMode: false,
	planContent: null as string | null,
	planApproval: null as {
		onApprove: () => void;
		onReject: () => void;
	} | null,

	// Client count
	clientCount: 0,

	// File preview
});

// Components should wrap in $derived() for reactive caching.

export function collapseSidebar(): void {
	uiState.sidebarCollapsed = true;
	localStorage.setItem(SIDEBAR_STORAGE_KEY, "true");
}

export function expandSidebar(): void {
	uiState.sidebarCollapsed = false;
	localStorage.setItem(SIDEBAR_STORAGE_KEY, "false");
}

export function toggleSidebar(): void {
	if (uiState.sidebarCollapsed) {
		expandSidebar();
	} else {
		collapseSidebar();
	}
}

export function setSidebarWidth(width: number): void {
	const clamped = Math.max(
		SIDEBAR_MIN_WIDTH,
		Math.min(SIDEBAR_MAX_WIDTH, Math.round(width)),
	);
	uiState.sidebarWidth = clamped;
	try {
		localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clamped));
	} catch {
		/* ignore */
	}
}

export function setSettledShelfOpen(open: boolean): void {
	uiState.settledShelfOpen = open;
	try {
		localStorage.setItem(SETTLED_SHELF_STORAGE_KEY, String(open));
	} catch {
		/* Storage may be unavailable; keep the in-memory preference. */
	}
}

export function setSessionGroupOpen(
	group: keyof typeof uiState.sessionGroupsOpen,
	open: boolean,
): void {
	uiState.sessionGroupsOpen[group] = open;
	try {
		localStorage.setItem(`session-group-${group}-open`, String(open));
	} catch {
		/* Storage may be unavailable; keep the in-memory preference. */
	}
}

export function setSnoozedShelfOpen(open: boolean): void {
	uiState.snoozedShelfOpen = open;
	try {
		localStorage.setItem(SNOOZED_SHELF_STORAGE_KEY, String(open));
	} catch {
		/* Storage may be unavailable; keep the in-memory preference. */
	}
}

export function setUsageFooterCollapsed(collapsed: boolean): void {
	uiState.usageFooterCollapsed = collapsed;
	try {
		localStorage.setItem(USAGE_FOOTER_STORAGE_KEY, String(collapsed));
	} catch {
		/* Storage may be unavailable; keep the in-memory preference. */
	}
}

export function setDraftsTrayOpen(open: boolean): void {
	uiState.draftsTrayOpen = open;
	try {
		localStorage.setItem(DRAFTS_TRAY_STORAGE_KEY, String(open));
	} catch {
		/* Storage may be unavailable; keep the in-memory preference. */
	}
}

export function markTerminalSettingsSeen(): void {
	uiState.terminalSettingsSeen = true;
	try {
		localStorage.setItem(TERMINAL_SETTINGS_SEEN_KEY, "true");
	} catch {
		/* Storage may be unavailable; keep the in-memory flag. */
	}
}

type ToastShorthandOptions = Pick<ToastCard, "duration" | "variant"> & {
	action?: { label: string; run: () => void };
};

/**
 * Show a toast card. The one-line form is shorthand for a card with only a
 * title, its inline `action` becoming the card's primary action.
 */
export function showToast(
	message: string,
	options?: ToastShorthandOptions,
): string;
export function showToast(card: ToastCard): string;
export function showToast(
	input: string | ToastCard,
	options: ToastShorthandOptions = {},
): string {
	const { action, ...rest } = options;
	const card: ToastCard =
		typeof input === "string"
			? {
					...rest,
					title: input,
					...(action ? { actions: [{ ...action, kind: "primary" }] } : {}),
				}
			: input;
	const toast: Toast = {
		...card,
		id: generateUuid(),
		actions: card.actions ?? [],
		variant: card.variant ?? "default",
		duration: card.duration ?? 7000,
	};
	// At most two cards, so the stack never climbs over the transcript. Older
	// toasts are dropped, actions and all, rather than queued out of sight.
	uiState.toasts = [
		...uiState.toasts.filter(
			(existing) =>
				existing.variant !== toast.variant ||
				existing.title !== toast.title ||
				existing.body !== toast.body ||
				existing.emphasis !== toast.emphasis ||
				existing.actions.some((action) => action.kind !== "dismiss") ||
				toast.actions.some((action) => action.kind !== "dismiss"),
		),
		toast,
	].slice(-2);

	// Auto-dismiss
	setTimeout(() => {
		dismissToast(toast.id);
	}, toast.duration);
	return toast.id;
}

export function dismissToast(id: string): void {
	uiState.toasts = uiState.toasts.filter((t) => t.id !== id);
}

/**
 * Show a confirm dialog. Returns a promise that resolves to true (confirm)
 * or false (cancel).
 */
export function confirm(
	text: string | ConfirmContent,
	actionLabel = "Confirm",
	returnFocus?: () => HTMLElement | null,
	worktreeChoice?: WorktreeConfirmChoice,
): Promise<boolean> {
	if (uiState.confirmDialog) return Promise.resolve(false);
	return new Promise((resolve) => {
		uiState.confirmDialog = {
			...(typeof text === "string" ? { text } : text),
			actionLabel,
			resolve,
			...(returnFocus ? { returnFocus } : {}),
			...(worktreeChoice ? { worktreeChoice } : {}),
		};
	});
}

export function resolveConfirm(result: boolean): void {
	if (uiState.confirmDialog) {
		uiState.confirmDialog.resolve(result);
		uiState.confirmDialog = null;
	}
}

export function openPanel(id: PanelId): void {
	uiState.openPanels = new Set([...uiState.openPanels, id]);
}

export function closePanel(id: PanelId): void {
	const next = new Set(uiState.openPanels);
	next.delete(id);
	uiState.openPanels = next;
}

export function closeAllPanels(): void {
	uiState.openPanels = new Set();
}

export function togglePanel(id: PanelId): void {
	if (uiState.openPanels.has(id)) {
		closePanel(id);
	} else {
		openPanel(id);
	}
}

export function showBanner(config: BannerConfig): void {
	// Don't duplicate
	if (uiState.banners.some((b) => b.id === config.id)) return;
	uiState.banners = [...uiState.banners, config];
}

export function removeBanner(id: string): void {
	uiState.banners = uiState.banners.filter((b) => b.id !== id);
}

export function enterRewindMode(): void {
	uiState.rewindActive = true;
	uiState.rewindSelectedUuid = null;
}

export function exitRewindMode(): void {
	uiState.rewindActive = false;
	uiState.rewindSelectedUuid = null;
}

export function selectRewindMessage(uuid: string | null): void {
	uiState.rewindSelectedUuid = uuid;
}

export function enterPlanMode(): void {
	uiState.planMode = true;
}

export function exitPlanMode(): void {
	uiState.planMode = false;
	uiState.planContent = null;
	uiState.planApproval = null;
}

export function setPlanContent(content: string): void {
	uiState.planContent = content;
}

export function setPlanApproval(
	onApprove: () => void,
	onReject: () => void,
): void {
	uiState.planApproval = { onApprove, onReject };
}

/** What the app-wide media viewer shows. */
export type MediaItem =
	| { kind: "image"; src: string }
	| { kind: "diagram"; source: string }
	/** src is the page route, without the theme fragment; sessionId owns the page's localhost servers. */
	| { kind: "page"; src: string; title: string; sessionId: string | undefined };

// Module-private so only openMediaViewer/closeMediaViewer can write it.
let mediaViewer = $state<MediaItem | null>(null);
// The control that opened the viewer. Safari never focuses a clicked button, so it is passed in, not read from focus.
// Kept after close: the dialog hands focus back once it has closed.
let mediaViewerOpener: HTMLElement | null = null;

export function getMediaViewer(): MediaItem | null {
	return mediaViewer;
}

export function getMediaViewerOpener(): HTMLElement | null {
	return mediaViewerOpener;
}

/** opener is the control pressed to open the viewer; closing returns focus to it. */
export function openMediaViewer(
	item: MediaItem,
	opener: EventTarget | null,
): void {
	mediaViewer = item;
	mediaViewerOpener = opener instanceof HTMLElement ? opener : null;
}

export function closeMediaViewer(): void {
	mediaViewer = null;
}

export function setClientCount(count: number): void {
	uiState.clientCount = count;
}

/** Reset transient per-session UI state (for project switch). */
export function resetProjectUI(): void {
	uiState.rewindActive = false;
	uiState.rewindSelectedUuid = null;
	uiState.planMode = false;
	uiState.planContent = null;
	uiState.planApproval = null;
	closeMediaViewer();
	uiState.openPanels = new Set();
	uiState.banners = [];
	uiState.opencodeConnections = {};
}
