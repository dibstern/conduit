import { Option, Schema } from "effect";
import { SvelteMap } from "svelte/reactivity";
import {
	BROWSER_STREAM_PATH,
	BrowserStreamDown,
	type BrowserStreamUp,
	type BrowserTabEntry,
	type BrowserTabId,
	type BrowserViewerKind,
	type BrowserViewport,
	type BrowserViewportPreset,
} from "../../contracts/browser.js";
import {
	BROWSER_VIEWPORT_MAX_PX,
	BROWSER_VIEWPORT_MIN_PX,
} from "../../contracts/page-constants.js";
import { toastFailure } from "../transport/rpc-errors.js";
import { rpc } from "../transport/ws-rpc-client.js";

/** Every project's Browser Tabs, replaced whole by each tab list frame. */
export const browserTabs = $state({ tabs: [] as readonly BrowserTabEntry[] });

/** The tab this device shows for each session. Memory only, never synced. */
const selectedTabs = new SvelteMap<string | null, string>();

export const sessionBrowserTabs = (sessionId: string | null) =>
	browserTabs.tabs.filter((tab) => tab.sessionId === sessionId);

/** The tab you picked, or the session's first once yours closes. */
export const selectedBrowserTab = (sessionId: string | null) => {
	const tabs = sessionBrowserTabs(sessionId);
	const picked = selectedTabs.get(sessionId);
	return tabs.find((tab) => tab.tabId === picked) ?? tabs[0];
};

export function selectBrowserTab(sessionId: string, tabId: string): void {
	selectedTabs.set(sessionId, tabId);
}

const HARNESS_INK = new Map<string | undefined, string>([
	["claude", "var(--color-harness-claude)"],
	["opencode", "var(--color-harness-opencode)"],
]);

/** The agent's colour for the ring, its pointer and its tab dot. Conduit has
 *  no Codex colour, so Codex and the rest take neutral ink (V5). */
export const agentColor = (driver: string | undefined) =>
	HARNESS_INK.get(driver) ?? "var(--color-text-muted)";

/** The viewport menu's pick: Fill, a preset, or none for a size the agent set. */
export const viewportPick = (viewport: BrowserViewport) =>
	viewport._tag === "preset" ? viewport.preset : viewport._tag;

export function setBrowserViewport(
	tabId: BrowserTabId,
	pick: "fill" | BrowserViewportPreset,
): void {
	void rpc("SetBrowserViewport", {
		tabId,
		viewport:
			pick === "fill" ? { _tag: "fill" } : { _tag: "preset", preset: pick },
	}).catch(toastFailure("Could not change the viewport"));
}

/** Open a fresh tab at a crashed tab's URL and show it in the crashed tab's place. */
export function reopenBrowserTab({ sessionId, url }: BrowserTabEntry): void {
	void rpc("OpenBrowserTab", { sessionId, target: { _tag: "url", url } }).then(
		({ tabId }) => selectBrowserTab(sessionId, tabId),
		toastFailure("Could not reload the tab"),
	);
}

export function goBackInBrowserTab(tabId: BrowserTabId): void {
	void rpc("NavigateBrowserTab", { tabId, navigation: { _tag: "back" } }).catch(
		toastFailure("Could not go back"),
	);
}

type StreamSlots = {
	[T in BrowserStreamDown["_tag"]]?: Extract<BrowserStreamDown, { _tag: T }>;
};
type ViewerReport = Extract<
	BrowserStreamUp,
	{ _tag: "viewerTheme" | "viewerSize" }
>;

const decodeDown = Schema.decodeUnknownOption(
	Schema.fromJsonString(BrowserStreamDown),
);

/**
 * A viewer on one tab's stream socket, full unless it says otherwise. Each message fills its tag's slot,
 * and the viewer's theme and size are sent again on every redial.
 */
const NO_MODIFIERS = { alt: false, ctrl: false, meta: false, shift: false };
/** The pause before a dropped stream socket redials. */
export const REDIAL_MS = 1000;

export class BrowserViewer {
	slots = $state<StreamSlots>({});
	/** Reconnecting once the socket has dropped, until a redial opens. */
	connection = $state<"connecting" | "open" | "reconnecting">("connecting");
	readonly #tabId: string;
	readonly #viewer: BrowserViewerKind;
	readonly #reports = new Map<ViewerReport["_tag"], ViewerReport>();
	#socket: WebSocket | null = null;
	#redial: ReturnType<typeof setTimeout> | undefined;
	#closed = false;

	constructor(tabId: string, viewer: BrowserViewerKind = "full") {
		this.#tabId = tabId;
		this.#viewer = viewer;
		this.#dial();
	}

	#dial(): void {
		this.#redial = undefined;
		const url = new URL(BROWSER_STREAM_PATH, location.href);
		url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
		url.search = new URLSearchParams({
			tabId: this.#tabId,
			viewer: this.#viewer,
		}).toString();
		const socket = new WebSocket(url);
		socket.onopen = () => {
			this.connection = "open";
			for (const report of this.#reports.values()) this.#send(report);
		};
		socket.onmessage = ({ data }) => {
			const message = decodeDown(data);
			// Each tag's slot holds that tag's message; the decode keeps them paired.
			if (Option.isSome(message))
				(this.slots as Record<string, BrowserStreamDown>)[message.value._tag] =
					message.value;
		};
		socket.onclose = () => {
			if (this.#closed) return;
			this.connection = "reconnecting";
			this.#redial = setTimeout(() => this.#dial(), REDIAL_MS);
		};
		this.#socket = socket;
	}

	/** Redial at once instead of waiting out the pause; a dial already under way has no pause to skip. */
	redialNow(): void {
		if (this.#redial === undefined) return;
		clearTimeout(this.#redial);
		this.#dial();
	}

	#send(message: BrowserStreamUp): void {
		if (this.#socket?.readyState === WebSocket.OPEN)
			this.#socket.send(JSON.stringify(message));
	}

	/** Tell the tab this viewer's theme or size, now and after each redial. */
	#report(message: ViewerReport): void {
		this.#reports.set(message._tag, message);
		this.#send(message);
	}

	/** Click the page at a point, as a tap does. Input is dropped while the socket is down. */
	tap(x: number, y: number): void {
		const at = { _tag: "pointer", x, y, modifiers: NO_MODIFIERS } as const;
		this.#send({ ...at, kind: "move", button: "none", clickCount: 0 });
		this.#send({ ...at, kind: "down", button: "left", clickCount: 1 });
		this.#send({ ...at, kind: "up", button: "left", clickCount: 1 });
	}

	/** Scroll the page under a point by page pixels, as a pan does. */
	scroll(x: number, y: number, deltaX: number, deltaY: number): void {
		this.#send({
			_tag: "wheel",
			x,
			y,
			deltaX,
			deltaY,
			modifiers: NO_MODIFIERS,
		});
	}

	reportTheme(theme: "light" | "dark"): void {
		this.#report({ _tag: "viewerTheme", theme });
	}

	/** The pane's size, clamped to the sides a viewport may have. */
	reportSize(width: number, height: number): void {
		const side = (px: number) =>
			Math.min(
				BROWSER_VIEWPORT_MAX_PX,
				Math.max(BROWSER_VIEWPORT_MIN_PX, Math.round(px)),
			);
		this.#report({
			_tag: "viewerSize",
			width: side(width),
			height: side(height),
		});
	}

	close(): void {
		this.#closed = true;
		clearTimeout(this.#redial);
		this.#redial = undefined;
		this.#socket?.close();
	}
}
