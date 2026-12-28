import { Option, Schema } from "effect";
import { SvelteMap, SvelteSet } from "svelte/reactivity";
import {
	BROWSER_STREAM_FORMAT,
	BROWSER_STREAM_PATH,
	BROWSER_STREAM_STALE,
	type BrowserCodec,
	type BrowserDriver,
	type BrowserFrame,
	BrowserStreamDown,
	type BrowserStreamUp,
	type BrowserTabEntry,
	BrowserTabId,
	type BrowserViewerKind,
	type BrowserViewport,
	type BrowserViewportPreset,
	decodeBrowserPicture,
} from "../../contracts/browser.js";
import {
	BROWSER_VIEWPORT_MAX_PX,
	BROWSER_VIEWPORT_MIN_PX,
} from "../../contracts/page-constants.js";
import { openViewer } from "../transport/environment-resources.js";
import type { Profile } from "../transport/pairing.js";
import { toastFailure } from "../transport/rpc-errors.js";
import { rpc } from "../transport/ws-rpc-client.js";
import { videoPictures } from "../utils/video-pictures.js";
import {
	localId,
	ownerOf,
	scopedId,
	scopeFields,
	sessionRef,
} from "./environment-session.svelte.js";
import { sessionState } from "./session.svelte.js";
import { sessionViewState } from "./session-view.svelte.js";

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

/** Sessions whose floating player you minimised on this device. Memory only. */
export const minimisedPlayers = new SvelteSet<string>();

/** The corner the floating player sits in on this device, and whether the
 *  phone's player is docked above the composer instead. Memory only. */
export const browserPlayer = $state({
	corner: "bottom-right" as `${"top" | "bottom"}-${"left" | "right"}`,
	docked: false,
});

/** Where you last tapped each tab's page, standing in for the field it
 *  focused, so the full view can keep that field above the keyboard. */
export const pageTapY = new SvelteMap<string, number>();

/** What you picked with This device on each tab: the address its page loads from here, or `false` for
 *  the stream. No pick shows a page you opened itself, and the agent's stream. In memory only, and
 *  kept while a paired machine reconnects, which empties its tab list. */
export const onThisDevice = new SvelteMap<string, string | false>();

/** Takes a tab list frame. A tab the agent opens shows in its session's
 *  player, never in place of a Browser view you are looking at. */
export function receiveBrowserTabs(
	rows: readonly BrowserTabEntry[],
	owner?: Profile,
): void {
	const tabs = owner
		? rows.map((tab) =>
				scopeFields(owner, tab, "sessionId", "tabId", "projectSlug"),
			)
		: rows;
	selectNewTabs(tabs);
	const prefix = owner && scopedId(owner, "");
	const other = browserTabs.tabs.filter((tab) =>
		prefix ? !tab.tabId.startsWith(prefix) : !!sessionRef(tab.tabId),
	);
	const next = [...other, ...tabs];
	const live = new Set(next.map((t) => t.tabId));
	for (const tab of browserTabs.tabs) {
		if (live.has(tab.tabId)) continue;
		forgetTab(tab);
	}
	browserTabs.tabs = next;
}
function selectNewTabs(tabs: readonly BrowserTabEntry[]) {
	const listed = new Set(browserTabs.tabs.map(({ tabId }) => tabId));
	for (const tab of tabs) {
		if (listed.has(tab.tabId) || tab.driver !== "agent") continue;
		minimisedPlayers.delete(tab.sessionId);
		const viewing =
			sessionState.currentId === tab.sessionId &&
			sessionViewState.rightPaneView === "browser";
		if (!viewing) selectBrowserTab(tab.sessionId, tab.tabId);
	}
}

function forgetTab({ tabId, sessionId }: BrowserTabEntry) {
	pageTapY.delete(tabId);
	if (selectedTabs.get(sessionId) === tabId) selectedTabs.delete(sessionId);
	minimisedPlayers.delete(sessionId);
}

const HARNESS_INK = new Map<string | undefined, string>([
	["claude", "var(--color-harness-claude)"],
	["opencode", "var(--color-harness-opencode)"],
]);

/** The agent's colour for the ring, its pointer and its tab dot. Conduit has
 *  no Codex colour, so Codex and the rest take neutral ink (V5). */
export const agentColor = (driver: string | undefined) =>
	HARNESS_INK.get(driver) ?? "var(--color-text-muted)";

/** Who drives, as the toggle says it: the agent is only "driving" during a Run. */
export const driverStatusLabel = (
	agentDrives: boolean,
	agentLabel: string,
	running: boolean,
) =>
	agentDrives
		? `${agentLabel} ${running ? "is driving" : "has control"}`
		: "You're driving";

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

/** Hand the tab to the other side, as of the switch you saw; a stale epoch is refused. */
export function switchBrowserDriver(
	tabId: BrowserTabId,
	{ driver, epoch }: { readonly driver: BrowserDriver; readonly epoch: number },
): void {
	void rpc("SetBrowserDriver", {
		tabId,
		driver: driver === "agent" ? "user" : "agent",
		epoch,
	}).catch(toastFailure("Could not switch who drives the tab"));
}

export function goBackInBrowserTab(tabId: BrowserTabId): void {
	void rpc("NavigateBrowserTab", { tabId, navigation: { _tag: "back" } }).catch(
		toastFailure("Could not go back"),
	);
}

/** Open an address in the tab, or move through its history. */
export function navigateBrowserTab(
	tabId: BrowserTabId,
	to: { readonly url: string } | "back" | "forward" | "reload",
): void {
	void rpc("NavigateBrowserTab", {
		tabId,
		navigation: typeof to === "string" ? { _tag: to } : { _tag: "url", ...to },
	}).catch(toastFailure("Could not open the address"));
}

/**
 * A frame as a viewer holds it: in place of the bytes, a JPEG's Blob for a canvas to decode
 * and its object URL for an img, or a decoded video frame's bitmap. `arrivedAt` is when it
 * came, on performance.now()'s clock.
 */
export type ShownFrame = Omit<BrowserFrame, "data"> & {
	readonly picture: Blob | ImageBitmap;
	readonly src: string | undefined;
	readonly arrivedAt: number;
};
type StreamSlots = {
	[T in Exclude<BrowserStreamDown["_tag"], "frame">]?: Extract<
		BrowserStreamDown,
		{ _tag: T }
	>;
} & { frame?: ShownFrame };
type ViewerReport = Extract<
	BrowserStreamUp,
	{ _tag: "viewerTheme" | "viewerSize" | "wantStats" | "decodes" }
>;

// Constrained Baseline, which every phone with WebCodecs decodes in hardware.
const H264_BASELINE = { codec: "avc1.42E01F", optimizeForLatency: true };

/** The picture codecs this browser decodes: JPEG always, H.264 where WebCodecs has it. */
// A browser without WebCodecs throws on VideoDecoder, which reads as JPEG only.
const decodable = (): Promise<readonly BrowserCodec[]> =>
	Promise.resolve()
		.then(() => VideoDecoder.isConfigSupported(H264_BASELINE))
		.then(
			({ supported }) => (supported ? ["jpeg", "h264"] : ["jpeg"]),
			() => ["jpeg"],
		);

/** An up message's fields, the tag left to the viewer. */
type PageInput<T extends BrowserStreamUp["_tag"]> = Omit<
	Extract<BrowserStreamUp, { _tag: T }>,
	"_tag"
>;

// A Blob has no close; checking for it keeps ImageBitmap out of places that lack it.
const release = (picture: Blob | ImageBitmap | undefined) => {
	if (picture !== undefined && "close" in picture) picture.close();
};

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
/** Whether this device shows Stream stats over its Browser tabs: in memory, off by default. */
export const streamStats = $state({ on: false });
/** About how long the page takes to zoom one pinch step; steps sent faster would queue up behind it. */
export const PINCH_STEP_MS = 80;

export class BrowserViewer {
	slots = $state<StreamSlots>({});
	/**
	 * Reconnecting once the socket has dropped, until a redial opens; gone once the tab is; stale once
	 * the daemon speaks a stream format this page wasn't built for.
	 */
	connection = $state<
		"connecting" | "open" | "reconnecting" | "gone" | "stale"
	>("connecting");
	/** Whether the daemon sends this viewer stream stats, into `slots.stats`. */
	statsOn = $state(false);
	readonly #tabId: string;
	readonly #viewer: BrowserViewerKind;
	readonly #reports = new Map<ViewerReport["_tag"], ViewerReport>();
	#socket: WebSocket | null = null;
	#redial: ReturnType<typeof setTimeout> | undefined;
	readonly #lifetime = new AbortController();
	readonly #machine: ReturnType<typeof ownerOf>;
	// Decodes the tab's H.264 frames, from the first one; a viewer sent none never has one.
	#video: ReturnType<typeof videoPictures> | undefined;
	#showing = Promise.resolve();
	/** The pinch not yet sent: the latest point, scaled by every step since the last one went. */
	#pinch: PageInput<"pinch"> = { x: 0, y: 0, scale: 1, source: "touch" };
	#pinchTimer: ReturnType<typeof setTimeout> | undefined;
	/** Copies waiting for the page's `copied` reply. */
	#copies: {
		resolve: (text: string) => void;
		reject: (error: Error) => void;
	}[] = [];

	/** Whether the page last showed a field under this point. */
	fieldAt(x: number, y: number): boolean {
		// Inside a rect, the point is past none of its four edges.
		return !!this.slots.fields?.rects.some(
			(rect) =>
				Math.max(
					rect.x - x,
					x - rect.x - rect.width,
					rect.y - y,
					y - rect.y - rect.height,
				) <= 0,
		);
	}

	constructor(tabId: string, viewer: BrowserViewerKind = "full") {
		this.#tabId = tabId;
		this.#machine = ownerOf(tabId);
		this.#machine?.signal.addEventListener("abort", () => this.close(), {
			once: true,
			signal: this.#lifetime.signal,
		});
		this.#viewer = viewer;
		this.#dial();
	}

	/** Tells the tab which picture codecs this browser decodes; a viewer that never asks gets JPEG. */
	decodeVideo(): void {
		void decodable().then((codecs) =>
			this.#report({ _tag: "decodes", codecs }),
		);
	}

	#dial(): void {
		this.#redial = undefined;
		// A copy sent on the last socket has no reply coming.
		for (const copy of this.#copies)
			copy.reject(new Error("The page disconnected before it copied"));
		this.#copies = [];
		const machine = this.#machine;
		if (machine) {
			const lifetime = this.#lifetime.signal;
			void openViewer(
				machine,
				BrowserTabId.make(localId(this.#tabId)),
				this.#viewer,
				lifetime,
			).then(
				(socket) => this.#attach(socket),
				() => this.#retry(),
			);
			return;
		}
		const url = new URL(BROWSER_STREAM_PATH, location.href);
		url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
		url.search = new URLSearchParams({
			tabId: this.#tabId,
			viewer: this.#viewer,
			format: BROWSER_STREAM_FORMAT,
		}).toString();
		this.#attach(new WebSocket(url));
	}

	#retry() {
		if (this.#lifetime.signal.aborted) return;
		this.connection = "reconnecting";
		this.#redial = setTimeout(() => this.#dial(), REDIAL_MS);
	}

	#attach(socket: WebSocket) {
		if (this.#lifetime.signal.aborted) {
			socket.close();
			return;
		}
		socket.binaryType = "arraybuffer";
		socket.onopen = () => {
			if (socket !== this.#socket || this.#lifetime.signal.aborted) return;
			this.connection = "open";
			for (const report of this.#reports.values()) this.#send(report);
		};
		socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
			if (socket !== this.#socket || this.#lifetime.signal.aborted) return;
			const message =
				typeof data === "string"
					? decodeDown(data)
					: decodeBrowserPicture(new Uint8Array(data));
			if (Option.isNone(message)) return;
			const down = message.value;
			// The acks time the link, so the daemon sends as many frames as it carries and no more.
			if (down._tag === "frame" || down._tag === "probe")
				this.#send({ _tag: "ack", seq: down.seq });
			if (down._tag === "frame") this.#show(down);
			// Every copy gets its own reply, in the order they were sent.
			else if (down._tag === "copied") this.#copies.shift()?.resolve(down.text);
			else if (down._tag !== "probe")
				// Each tag's slot holds that tag's message; the decode keeps them paired.
				(this.slots as Record<string, BrowserStreamDown>)[down._tag] = down;
		};
		socket.onclose = ({ code }) => {
			if (this.#lifetime.signal.aborted || socket !== this.#socket) return;
			this.#socket = null;
			this.#video?.close();
			this.#video = undefined;
			clearTimeout(this.#pinchTimer);
			this.#pinchTimer = undefined;
			// The server closes 4404 once the tab is gone, and 4426 to a page built for another format; no redial helps.
			if (code === 4404 || code === BROWSER_STREAM_STALE) {
				this.connection = code === 4404 ? "gone" : "stale";
				for (const copy of this.#copies.splice(0))
					copy.reject(new Error("The page closed before it copied"));
				return;
			}
			this.#retry();
		};
		this.#socket = socket;
	}

	// Frames show in the order they came, though a video frame takes a while to decode.
	#show({ data, ...header }: BrowserFrame): void {
		const socket = this.#socket;
		const arrivedAt = performance.now();
		const picture: Promise<Blob | ImageBitmap | undefined> =
			header.codec === "h264"
				? (this.#video ??= videoPictures(() =>
						this.#send({ _tag: "keyframe" }),
					)).decode(header.seq, data, header.key)
				: // Blob takes only an unshared buffer, which a copy is.
					Promise.resolve(new Blob([data.slice()], { type: "image/jpeg" }));
		this.#showing = this.#showing
			.then(() => picture)
			.then((shown) => {
				if (socket !== this.#socket || this.#lifetime.signal.aborted)
					return release(shown);
				if (shown === undefined) return;
				this.#forgetFrame();
				this.slots.frame = {
					...header,
					picture: shown,
					src: shown instanceof Blob ? URL.createObjectURL(shown) : undefined,
					arrivedAt,
				};
			});
	}

	/** The shown frame holds its JPEG's object URL until revoked, and its bitmap until closed. */
	#forgetFrame(): void {
		const shown = this.slots.frame;
		if (shown?.src !== undefined) URL.revokeObjectURL(shown.src);
		release(shown?.picture);
	}

	/** Redial at once instead of waiting out the pause; a dial already under way has no pause to skip. */
	redialNow(): void {
		if (this.#redial === undefined) return;
		clearTimeout(this.#redial);
		this.#dial();
	}

	/** Input is dropped while the socket is down. */
	#send(message: BrowserStreamUp): void {
		if (
			!this.#lifetime.signal.aborted &&
			this.#socket?.readyState === WebSocket.OPEN
		)
			this.#socket.send(JSON.stringify(message));
	}

	/** Tell the tab this viewer's theme or size, now and after each redial. */
	#report(message: ViewerReport): void {
		this.#reports.set(message._tag, message);
		this.#send(message);
	}

	/** Move, press or release the mouse at a page point. */
	pointer(input: PageInput<"pointer">): void {
		this.#send({ _tag: "pointer", ...input });
	}

	/** Click the page at a point, as a tap does. */
	tap(x: number, y: number): void {
		const at = { x, y, modifiers: NO_MODIFIERS };
		this.pointer({ ...at, kind: "move", button: "none", clickCount: 0 });
		this.pointer({ ...at, kind: "down", button: "left", clickCount: 1 });
		this.pointer({ ...at, kind: "up", button: "left", clickCount: 1 });
	}

	/** Scroll the page under a point by page pixels, as a pan or a wheel does. */
	scroll(
		x: number,
		y: number,
		deltaX: number,
		deltaY: number,
		modifiers = NO_MODIFIERS,
	): void {
		this.#send({ _tag: "wheel", x, y, deltaX, deltaY, modifiers });
	}

	/** Zoom the page by `scale` about a point, gathering the steps of a fast pinch into one. */
	pinch(input: PageInput<"pinch">): void {
		this.#pinch = { ...input, scale: input.scale * this.#pinch.scale };
		this.#pinchTimer ??= setTimeout(() => {
			this.#pinchTimer = undefined;
			this.#send({ _tag: "pinch", ...this.#pinch });
			this.#pinch = { ...this.#pinch, scale: 1 };
		}, PINCH_STEP_MS);
	}

	/** Press or release a key the page takes as a key rather than as text. */
	key(input: PageInput<"key">): void {
		this.#send({ _tag: "key", ...input });
	}

	/** Type text into the page's focused field. */
	type(text: string): void {
		this.#send({ _tag: "text", text });
	}

	/** An IME composition's progress; its end commits the text. */
	compose(input: PageInput<"composition">): void {
		this.#send({ _tag: "composition", ...input });
	}

	paste(text: string): void {
		this.#send({ _tag: "paste", text });
	}

	/** Pick options in the page's open select menu, or close it with none. */
	chooseOption(input: PageInput<"selectChoice">): void {
		this.#send({ _tag: "selectChoice", ...input });
	}

	/** Answer the page's open dialog. */
	answerDialog(input: PageInput<"dialogAnswer">): void {
		this.#send({ _tag: "dialogAnswer", ...input });
	}

	/** The page's selected text, from the reply to a copy; refused while the socket is down. */
	copy(): Promise<string> {
		return new Promise((resolve, reject) => {
			// An unsent copy must not wait in line, or it takes the next copy's reply.
			if (this.#socket?.readyState !== WebSocket.OPEN)
				return reject(new Error("The page isn't connected"));
			this.#copies.push({ resolve, reject });
			this.#send({ _tag: "copy" });
		});
	}

	wantStats(on: boolean): void {
		if (on === this.statsOn) return;
		this.statsOn = on;
		delete this.slots.stats;
		this.#report({ _tag: "wantStats", on });
	}

	/** The viewer drew `frame`; while stats are on the daemon hears how long it waited. */
	drawn(frame: ShownFrame): void {
		if (this.statsOn)
			this.#send({
				_tag: "drawn",
				seq: frame.seq,
				heldMs: performance.now() - frame.arrivedAt,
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
		this.#lifetime.abort();
		for (const copy of this.#copies.splice(0))
			copy.reject(new Error("Viewer closed"));
		clearTimeout(this.#redial);
		clearTimeout(this.#pinchTimer);
		this.#redial = undefined;
		this.#socket?.close();
		this.#video?.close();
		this.#forgetFrame();
	}
}
