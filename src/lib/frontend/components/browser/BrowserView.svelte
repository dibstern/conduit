<!-- One Browser Tab as a full viewer: its URL row, the Driver toggle and the live page (V1, V3, V5).
     While you drive, the mouse, wheel and keys reach the page; a phone gets its own header and drives it by touch (V8, V9). -->
<script lang="ts">
	import { untrack } from "svelte";
	import type { BrowserTabAppearance } from "../../../contracts/browser.js";
	import { BROWSER_VIEWPORT_PRESETS } from "../../../contracts/page-constants.js";
	import { sessionRef } from "../../stores/environment-session.svelte.js";
	import { agentColor, BrowserViewer, driverStatusLabel, goBackInBrowserTab, navigateBrowserTab, onThisDevice, pageTapY, reopenBrowserTab, selectedBrowserTab, setBrowserViewport, type ShownFrame, streamStats, switchBrowserDriver, viewportPick } from "../../stores/browser-tabs.svelte.js";
	import { isProcessing } from "../../stores/chat.svelte.js";
	import { keepTile, ScrollFollower, type Tile } from "../../stores/scroll-follower.js";
	import { getSessionDriver } from "../../stores/discovery.svelte.js";
	import { sessionViewState, setRightPaneView } from "../../stores/session-view.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { terminalState } from "../../stores/terminal.svelte.js";
	import { themeState } from "../../stores/theme.svelte.js";
	import { showToast } from "../../stores/ui.svelte.js";
	import { toastFailure } from "../../transport/rpc-errors.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import { copyToClipboard } from "../../utils/clipboard.js";
	import { deviceAddress, landingHere, localLinkTarget, onThisMachine } from "../../utils/links.js";
	import { getProviderPresentation } from "../../utils/provider-presentation.js";
	import Button from "../ui/Button.svelte";
	import TextInput from "../ui/TextInput.svelte";
	import Icon from "../ui/Icon.svelte";
	import Menu from "../ui/Menu.svelte";
	import MenuCheckboxItem from "../ui/MenuCheckboxItem.svelte";
	import MenuGroup from "../ui/MenuGroup.svelte";
	import MenuItem from "../ui/MenuItem.svelte";
	import MenuRadioGroup from "../ui/MenuRadioGroup.svelte";
	import MenuRadioItem from "../ui/MenuRadioItem.svelte";
	import MenuSeparator from "../ui/MenuSeparator.svelte";
	import { toggleTerminal } from "../layout/chrome-actions.js";
	import { currentServers, sessionViews } from "../layout/session-views.js";
	import BrowserDriverToggle from "./BrowserDriverToggle.svelte";
	import BrowserPageDialog from "./BrowserPageDialog.svelte";
	import BrowserSelectMenu from "./BrowserSelectMenu.svelte";
	import BrowserStreamStats from "./BrowserStreamStats.svelte";
	import BrowserStatePage, { type BrowserState } from "./BrowserStatePage.svelte";
	import BrowserTabCount from "./BrowserTabCount.svelte";

	const { visible = true, onClose }: { pane?: boolean; onClose?: () => void; visible?: boolean } = $props();

	const PRESETS = [["phone", "Phone"], ["tablet", "Tablet"], ["desktop", "Desktop"]] as const;
	const APPEARANCES: readonly (readonly [BrowserTabAppearance, string])[] = [
		["page", "Page default"],
		["follow", "Follow conduit's light/dark"],
		["light", "Light"],
		["dark", "Dark"],
	];
	/** How far a finger moves before a tap becomes a pan. */
	const TAP_SLOP_PX = 8;
	/** How long after a touch the mouse events iOS adds to it are ignored. */
	const COMPAT_MOUSE_MS = 800;
	/** Room kept below the tapped field when the keyboard covers the page. */
	const FIELD_CLEARANCE_PX = 48;
	/** Why the session network policy refused a navigation, by its reason code. */
	const REFUSALS: Readonly<Record<string, string>> = {
		"other-session-server": "It belongs to another session. This browser only opens the dev servers this session started.",
		"not-session-server": "This session didn't start it. This browser only opens the dev servers this session started.",
		"server-stopped": "The dev server that was here has stopped. Start it again, then go back to it.",
		"conduit-port": "That's conduit itself, which a session's browser never opens.",
		"dns-failed": "The host name didn't resolve, so there was nothing to check it against.",
	};
	/** How far one wheel line scrolls, for wheels that count lines rather than pixels. */
	const WHEEL_LINE_PX = 40;
	const HINT_MS = 3000;
	const MOUSE_BUTTONS = ["left", "middle", "right"] as const;
	/** Keys the page must not see as key presses: IME and dead keys compose into text first. */
	const COMPOSING_KEYS = new Set(["Process", "Dead", "Unidentified"]);

	const tab = $derived(selectedBrowserTab(sessionState.currentId));
	const tabId = $derived(tab?.tabId);
	const sessionDriver = $derived(getSessionDriver(sessionState.currentId ?? ""));
	const agent = $derived(getProviderPresentation(sessionDriver));
	let viewer = $state<BrowserViewer>();
	let surface = $state<HTMLDivElement>();
	let surfaceWidth = $state(0);
	let surfaceHeight = $state(0);
	let frameBox = $state<HTMLDivElement>();
	let keyboardInput = $state<HTMLInputElement>();
	/** A finger on the page. It `follows` when the follower moves the page with it, and `caught` a glide, so it clicks nothing. */
	let touch: { pointerId: number; startX: number; startY: number; lastX: number; lastY: number; panned: boolean; follows: boolean; caught: boolean } | undefined;
	type ScreenPoint = { clientX: number; clientY: number };
	/** A second finger makes the touch a pinch until both lift: each finger by pointer id, and how far apart they last were. */
	let pinch: { fingers: Map<number, ScreenPoint>; apart: number } | undefined;
	/** A Safari gesture's scale when it last zoomed the page. */
	let gestureScale = 1;
	/** When a touch last ended; iOS follows a tap with mouse events even after a prevented pointerdown. */
	let touchEndedAt = -Infinity;
	let keyboardInset = $state(0);
	/** Keys sent down and not yet up, by code, so a blur can release them. */
	const heldKeys = new Map<string, string>();
	/** What you're typing into the address field, while you are. */
	let draft = $state<string>();
	/** When you last tried to use the page while the agent drives. */
	let hintAt = $state(0);
	const compact = $derived(sessionViewState.compact);
	/** Where the last tap landed on the page, here or in the dock. */
	const focusY = $derived(tabId ? pageTapY.get(tabId) : undefined);

	let canvas = $state<HTMLCanvasElement>();
	/** Moves the drawn page with your finger ahead of the frames, and wheels the page after it. */
	let follower = new ScrollFollower({ predict: true });
	/** Pictures drawn, oldest first: older ones fill what the newest leaves while the view runs ahead. */
	let tiles: Tile<ImageBitmap>[] = [];
	/** The scroll region a screen either side of where it last settled, drawn where no picture reaches. */
	let overscan: { readonly picture: ImageBitmap; readonly epoch: number; readonly top: number; readonly width: number; readonly height: number } | undefined;
	/** The page scroll drawn at the frame's top. */
	let view = 0;
	/** Where the follower's wheel steps land, and the sideways scroll to send with the next one. */
	let wheelAt = { x: 0, y: 0 };
	let sideways = 0;
	let refreshing = 0;
	/** Decodes started, and the newest drawn: a picture that decodes after a newer one is dropped. */
	let decodes = 0;
	let drawnDecode = 0;
	/** The newest decoded frame, until a refresh draws it. */
	let notYetDrawn: ShownFrame | undefined;

	$effect(() => {
		if (!visible || !tabId) return;
		// A page showing itself needs no picture, but its tab stays watched, so the daemon keeps it open.
		const attached = new BrowserViewer(tabId, itself ? "thumbnail" : "full");
		// Video is for a phone's link; a desktop viewer stays on JPEG.
		if (!itself && matchMedia("(pointer: coarse)").matches) attached.decodeVideo();
		viewer = attached;
		return () => {
			attached.close();
			viewer = undefined;
			cancelAnimationFrame(refreshing);
			refreshing = 0;
			drawnDecode = ++decodes;
			for (const tile of tiles) tile.picture.close();
			tiles = [];
			overscan?.picture.close();
			overscan = undefined;
			follower = new ScrollFollower({ predict: true });
		};
	});
	$effect(() => viewer?.reportTheme(themeState.resolved));
	$effect(() => {
		if (surfaceWidth > 0 && surfaceHeight > 0) viewer?.reportSize(surfaceWidth, surfaceHeight);
	});

	const slots = $derived(viewer?.slots ?? {});
	// The tab list and the stream both echo a switch; the higher epoch is the newer.
	const driver = $derived(tab && (slots.driver && slots.driver.epoch >= tab.driverEpoch ? slots.driver : { driver: tab.driver, epoch: tab.driverEpoch }));
	const agentDrives = $derived(driver?.driver === "agent");
	const agentLabel = $derived(agent?.label ?? "The agent");
	const driverStatus = $derived(driverStatusLabel(agentDrives, agentLabel, isProcessing()));
	const driverAction = $derived(agentDrives ? "Take control" : `Hand back to ${agent?.label ?? "the agent"}`);
	const frame = $derived(slots.frame);
	/** The page's open select menu, which only you choose from. */
	const selectMenu = $derived(slots.selectMenu?.menu ?? undefined);
	const pageDialog = $derived(slots.dialog?.dialog ?? undefined);
	const scale = $derived(frame && frame.width > 0 && frame.height > 0 ? Math.min(surfaceWidth / frame.width, surfaceHeight / frame.height) : 0);
	const address = $derived.by(() => {
		const url = slots.navigation?.url ?? tab?.url ?? "";
		if (!URL.canParse(url)) return { url, host: url, rest: "" };
		const { host, pathname, search, hash } = new URL(url);
		return { url, host, rest: `${pathname === "/" ? "" : pathname}${search}${hash}` };
	});

	/** A tab on another machine you paired, whose localhost is never this device's. */
	const paired = $derived(!!tabId && !!sessionRef(tabId));
	const reach = $derived({ servers: currentServers(), conduit: location, serversHere: !paired && onThisMachine(location) });
	/** Where the tab's page loads on this device, or none when it can only stream. */
	const here = $derived(deviceAddress(address.url, { ...reach, frameable: tab?.frameable ?? false }));
	/** Set for a localhost page, with no address off the session's servers. */
	const local = $derived(localLinkTarget(address.url, reach.servers));
	/** A localhost page on another machine, which this device opens only through the gate. */
	const ungated = $derived(local?.href === address.url && !reach.serversHere);
	const needsGate = $derived(ungated && !paired);
	/** The page's address for your own browser. */
	const outside = $derived(ungated ? undefined : local ? local.href : /^https?:/.test(address.url) ? address.url : undefined);
	/**
	 * What this device's own frame loads instead of the stream. A page you opened shows itself until the agent
	 * uses its tab: from then on what you do there, like signing in, must happen in the agent's browser.
	 * An address you picked with This device stays as the tab moves on, and through a server stopping, so the
	 * gate's "Server stopped" page shows there. A preset size is only the stream's.
	 */
	const itself = $derived.by(() => {
		if (!tab) return undefined;
		const pick = onThisDevice.get(tab.tabId);
		if (pick !== undefined) return pick || undefined;
		return tab.yours && viewportPick(tab.viewport) === "fill" ? landingHere(tab.yours, reach) : undefined;
	});
	let deviceFrame = $state<HTMLIFrameElement>();

	function toggleDevice() {
		if (!tabId) return;
		if (itself) onThisDevice.set(tabId, false);
		else if (here) onThisDevice.set(tabId, here);
		else showToast("Turn on Tailscale serve in Settings");
	}

	/** Drops the address you picked, once you send the tab elsewhere or give it a size. */
	function forgetPickedAddress() {
		if (tabId && onThisDevice.get(tabId)) onThisDevice.delete(tabId);
	}

	/** The Terminal lives beside chat, which an expanded pane hides, so the empty Browser steps aside rather than toggling a panel nobody can see. */
	function openTerminal() {
		setRightPaneView("closed");
		if (!terminalState.panelOpen) toggleTerminal();
	}

	/** What stands in for the page when there is none to show (V22, V23). */
	const statePage = $derived.by((): BrowserState | undefined => {
		if (!tab) {
			const view = (id: string) => sessionViews.find((candidate) => candidate.id === id);
			return currentServers().length === 0
				? { state: "empty", icon: "compass", title: "Nothing to browse yet", detail: `This session has no dev servers running. Ask ${agent?.label ?? "the agent"} to start one, or start it in the Terminal.`, action: { icon: "terminal", label: "Open Terminal", run: openTerminal } }
				: { state: "empty", icon: "compass", title: "No tabs open", detail: "Open one of this session's dev servers from Servers.", action: { icon: "globe", label: "Open Servers", run: () => view("servers")?.select() } };
		}
		if (tab.crashed) return { state: "crashed", icon: "bug", tone: "error", title: "This tab crashed", detail: "The browser under this page stopped. Reload the tab to open the page again.", action: { icon: "rotate-cw", label: "Reload tab", run: () => reopenBrowserTab(tab) } };
		const refused = slots.navigation?.refused;
		if (refused) {
			const back = slots.navigation?.canGoBack;
			return { state: "refused", icon: "shield-x", tone: "error", title: `${refused.host}:${refused.port} isn't this session's`, detail: REFUSALS[refused.reason] ?? "This browser only opens the dev servers this session started.", code: `Blocked by session network policy · ${refused.reason}`, action: back ? { icon: "arrow-left", label: "Go back", run: () => goBackInBrowserTab(tab.tabId) } : { icon: "x", label: "Close tab", run: closeTab } };
		}
		if (viewer?.connection === "stale") return { state: "stale", icon: "circle-arrow-up", tone: "warning", title: "Conduit updated", detail: "This page was loaded before conduit updated, so it can't show the tab. Reload conduit to pick up the new version.", action: { icon: "rotate-cw", label: "Reload conduit", run: () => location.reload() }, overlay: true };
		if (viewer?.connection === "reconnecting") return { state: "reconnecting", icon: "wifi-off", tone: "warning", title: "Reconnecting…", detail: `The stream dropped. ${agentLabel} keeps working; the page comes back when the stream does.`, code: "Retrying every second", action: { icon: "rotate-cw", label: "Try now", run: () => viewer?.redialNow() }, overlay: true };
		return undefined;
	});

	// Keys reach the page through a stand-in input. A click focuses it on the desktop; on the phone the page's
	// focused field does, which raises the keyboard. Handing the page to the agent gives the keys back to conduit.
	const wantsKeyboard = $derived(!itself && compact && !agentDrives && slots.editableFocus?.focused === true);
	$effect(() => {
		if (wantsKeyboard) keyboardInput?.focus({ preventScroll: true });
		// Every report settles a tap that guessed a field, even one that leaves wantsKeyboard as it was. No report yet says nothing.
		else if (slots.editableFocus && (compact || agentDrives) && keyboardInput && document.activeElement === keyboardInput) keyboardInput.blur();
	});
	$effect(() => {
		if (!hintAt) return;
		const timer = setTimeout(() => (hintAt = 0), HINT_MS);
		return () => clearTimeout(timer);
	});
	// The keyboard shrinks only the visual viewport, so the tab keeps its size and the page pans instead.
	$effect(() => {
		const viewport = window.visualViewport;
		if (!wantsKeyboard || !viewport || !surface) return;
		const box = surface;
		const measure = () => (keyboardInset = Math.max(0, box.getBoundingClientRect().bottom - (viewport.offsetTop + viewport.height)));
		measure();
		viewport.addEventListener("resize", measure);
		viewport.addEventListener("scroll", measure);
		return () => {
			viewport.removeEventListener("resize", measure);
			viewport.removeEventListener("scroll", measure);
			keyboardInset = 0;
		};
	});
	const pan = $derived.by(() => {
		if (!frame || keyboardInset === 0 || focusY === undefined) return 0;
		const visibleHeight = surfaceHeight - keyboardInset;
		const frameTop = (surfaceHeight - frame.height * scale) / 2;
		return Math.max(0, Math.min(frameTop + frame.height * scale - visibleHeight, frameTop + focusY * scale + FIELD_CLEARANCE_PX - visibleHeight));
	});

	$effect(() => {
		const on = streamStats.on;
		const attached = viewer;
		if (attached) untrack(() => attached.wantStats(on));
	});
	// Pictures decode off the main thread and the newest decoded wins, so a slow one never stalls the next.
	$effect(() => {
		const shown = frame;
		if (!shown) return;
		const decode = ++decodes;
		void createImageBitmap(shown.picture).then((picture) => {
			if (decode < drawnDecode) return picture.close();
			drawnDecode = decode;
			follower.seen(performance.now(), shown);
			const kept = keepTile(tiles, { ...shown, picture });
			for (const tile of tiles) if (!kept.includes(tile)) tile.picture.close();
			tiles = kept;
			notYetDrawn = shown;
			wake();
		}, () => undefined);
	});
	$effect(() => {
		const shown = slots.overscan;
		if (!shown) return;
		const { data, ...place } = shown;
		void createImageBitmap(new Blob([data.slice()], { type: "image/jpeg" })).then((picture) => {
			if (slots.overscan !== shown) return picture.close();
			overscan?.picture.close();
			overscan = { ...place, picture };
			wake();
		}, () => undefined);
	});
	// A new or resized canvas starts blank, and a still page sends no frame to fill it.
	$effect(() => {
		if (canvas && scale > 0) wake();
	});
	// Handing the page to the agent drops your glide, and its frames show as they come.
	$effect(() => {
		if (!agentDrives) return;
		follower.reset();
		wake();
	});

	function wake() {
		if (!refreshing) refreshing = requestAnimationFrame(refresh);
	}

	/** Each refresh draws the page where the follower has it and wheels the page after it. */
	function refresh(at: number) {
		refreshing = 0;
		const tick = follower.tick(at);
		view = tick.view;
		if (tick.step || sideways) viewer?.scroll(wheelAt.x, wheelAt.y, sideways, tick.step);
		sideways = 0;
		draw();
		// Stream stats time a frame to the refresh that first draws it.
		if (notYetDrawn) viewer?.drawn(notYetDrawn);
		notYetDrawn = undefined;
		if (follower.busy) wake();
	}

	function draw() {
		const context = canvas?.getContext("2d");
		const newest = tiles.at(-1);
		if (!canvas || !context || !frame || !newest) return;
		const width = Math.round(frame.width * scale * devicePixelRatio);
		const height = Math.round(frame.height * scale * devicePixelRatio);
		if (canvas.width !== width) canvas.width = width;
		if (canvas.height !== height) canvas.height = height;
		// The picture is usually shrunk onto the canvas: low quality blurs its text.
		context.imageSmoothingQuality = "high";
		context.setTransform(width / newest.width, 0, 0, height / newest.height, 0, 0);
		context.clearRect(0, 0, newest.width, newest.height);
		const map = slots.scrollMap?.epoch === newest.epoch ? slots.scrollMap : undefined;
		// Older pictures only fill what the newest leaves uncovered, so a view on the newest draws it alone.
		if (view === newest.scrollY || !map) {
			for (const tile of view === newest.scrollY ? [newest] : tiles) context.drawImage(tile.picture, 0, tile.scrollY - view, tile.width, tile.height);
			return;
		}
		// Only the region moves: the page around it and the bands over it hold still where the newest has them.
		const { region, bands } = map;
		context.drawImage(newest.picture, 0, 0, newest.width, newest.height);
		context.clearRect(region.x, region.y, region.width, region.height);
		context.save();
		context.beginPath();
		context.rect(region.x, region.y, region.width, region.height);
		context.clip();
		if (overscan?.epoch === newest.epoch) context.drawImage(overscan.picture, region.x, region.y + overscan.top - view, overscan.width, overscan.height);
		for (const tile of tiles) {
			const by = tile.scrollY - view;
			context.save();
			// Each picture gives only its own region, moved with it, less its own bands, which are left to the newest.
			// Bands are cut one at a time: in one evenodd path, two that overlap would keep their overlap.
			context.beginPath();
			context.rect(region.x, region.y + by, region.width, region.height);
			context.clip();
			for (const band of bands) {
				context.beginPath();
				context.rect(region.x, region.y + by, region.width, region.height);
				context.rect(band.x, band.y + by, band.width, band.height);
				context.clip("evenodd");
			}
			context.drawImage(tile.picture, 0, by, tile.width, tile.height);
			context.restore();
		}
		context.restore();
		context.save();
		context.beginPath();
		for (const band of bands) context.rect(band.x, band.y, band.width, band.height);
		context.clip();
		context.drawImage(newest.picture, 0, 0, newest.width, newest.height);
		context.restore();
	}

	/** The event's point on the page, or none off the frame unless `clamp` pulls it to the frame's edge. */
	function pagePoint(event: ScreenPoint, clamp = false) {
		const box = frameBox?.getBoundingClientRect();
		if (!frame || !box || scale <= 0) return undefined;
		const x = (event.clientX - box.left) / scale;
		const y = (event.clientY - box.top) / scale;
		if (clamp) return { x: Math.min(frame.width, Math.max(0, x)), y: Math.min(frame.height, Math.max(0, y)) };
		return x >= 0 && y >= 0 && x <= frame.width && y <= frame.height ? { x, y } : undefined;
	}

	const modifiers = (event: MouseEvent | KeyboardEvent) => ({ alt: event.altKey, ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey });

	// Touching the page never takes control: while the agent drives it sends nothing and says where the switch is.
	function pointerDown(event: PointerEvent) {
		if (statePage || pageDialog) return;
		// A press off an open select menu closes it, as a native one does, and goes no further.
		if (selectMenu) closeSelectMenu(event);
		else if (agentDrives) hintAt = Date.now();
		else if (event.pointerType === "touch") touchDown(event);
		// A drag keeps reaching the page after it leaves the surface.
		else surface?.setPointerCapture(event.pointerId);
	}

	// While you drive, a tap clicks the page, a pan scrolls it and a pinch zooms it.
	function touchDown(event: PointerEvent) {
		// No compatibility mouse events, whose focus change would drop the keyboard.
		event.preventDefault();
		const at = { clientX: event.clientX, clientY: event.clientY };
		if (!touch) {
			// A zoomed page pans inside its frame, which the follower can't draw ahead, and only the region scrolls.
			const map = slots.scrollMap?.epoch === frame?.epoch ? slots.scrollMap : undefined;
			const point = pagePoint(at);
			const inRegion = !map || (point !== undefined && within(point, map.region));
			const follows = frame?.zoom === 1 && inRegion;
			touch = { pointerId: event.pointerId, startX: at.clientX, startY: at.clientY, lastX: at.clientX, lastY: at.clientY, panned: false, follows, caught: follows && follower.press(event.timeStamp, at.clientY / scale) };
			wheelAt = pagePoint(at, true) ?? wheelAt;
		} else if (!pinch) {
			const first = { clientX: touch.lastX, clientY: touch.lastY };
			pinch = { fingers: new Map([[touch.pointerId, first], [event.pointerId, at]]), apart: distance(first, at) };
			if (touch.follows) stopFollowing(event);
		} else return;
		surface?.setPointerCapture(event.pointerId);
	}

	const within = (point: { x: number; y: number }, rect: { x: number; y: number; width: number; height: number }) =>
		point.x >= rect.x && point.x < rect.x + rect.width && point.y >= rect.y && point.y < rect.y + rect.height;

	const distance = (a: ScreenPoint, b: ScreenPoint) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

	// The page zooms as the fingers spread or close, about the point between them.
	function pinchMove(event: PointerEvent, held: NonNullable<typeof pinch>) {
		if (!held.fingers.has(event.pointerId)) return;
		held.fingers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
		const [a, b] = [...held.fingers.values()];
		// One finger has lifted, and the other alone does nothing until it does too.
		if (!a || !b) return;
		const apart = distance(a, b);
		const point = pagePoint({ clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 });
		if (point && apart > 0 && held.apart > 0) viewer?.pinch({ ...point, scale: apart / held.apart, source: "touch" });
		held.apart = apart;
	}

	// A pinch clicks nothing, and ends once both fingers lift.
	function pinchUp(event: PointerEvent, held: NonNullable<typeof pinch>) {
		held.fingers.delete(event.pointerId);
		if (held.fingers.size > 0) return;
		pinch = undefined;
		touch = undefined;
		touchEndedAt = event.timeStamp;
	}

	function touchMove(event: PointerEvent) {
		if (pinch) return pinchMove(event, pinch);
		if (event.pointerId !== touch?.pointerId) return;
		if (!touch.panned && Math.hypot(event.clientX - touch.startX, event.clientY - touch.startY) < TAP_SLOP_PX) return;
		touch.panned = true;
		if (touch.follows) {
			// A busy refresh merges moves into one event, and a lift's speed needs each (Safari 18.2+ lists them).
			const merged = "getCoalescedEvents" in event ? event.getCoalescedEvents() : [];
			for (const moved of merged.length > 0 ? merged : [event]) follower.move(moved.timeStamp, moved.clientY / scale);
			// Drawn now rather than at the next refresh, which may be most of a frame away.
			view = follower.view(event.timeStamp);
			draw();
			sideways += (touch.lastX - event.clientX) / scale;
			wake();
		} else {
			const point = pagePoint(event);
			if (point) viewer?.scroll(point.x, point.y, (touch.lastX - event.clientX) / scale, (touch.lastY - event.clientY) / scale);
		}
		touch.lastX = event.clientX;
		touch.lastY = event.clientY;
	}

	function touchUp(event: PointerEvent) {
		if (pinch) return pinchUp(event, pinch);
		if (event.pointerId !== touch?.pointerId) return;
		const { panned, follows, caught } = touch;
		touch = undefined;
		touchEndedAt = event.timeStamp;
		if (follows) {
			follower.lift(event.timeStamp);
			wake();
		}
		const point = panned || caught ? undefined : pagePoint(event);
		if (!point || !viewer || !frame) return;
		// The tap lands where you saw it, which is off the newest frame while the view eases back to it, but for the bands, which hold still.
		const map = slots.scrollMap?.epoch === frame.epoch ? slots.scrollMap : undefined;
		const pinned = map?.bands.some((band) => within(point, band)) ?? false;
		const y = point.y + (follows && !pinned ? view - frame.scrollY : 0);
		if (tabId) pageTapY.set(tabId, y);
		viewer.tap(point.x, y);
		// iOS raises the keyboard only for focus inside a gesture, so a tap on a field focuses before the page says it did.
		if (wantsKeyboard || viewer.fieldAt(point.x, y)) keyboardInput?.focus({ preventScroll: true });
	}

	function touchCancel(event: PointerEvent) {
		if (touch?.follows && !pinch) stopFollowing(event);
		touch = undefined;
		pinch = undefined;
	}

	function stopFollowing(event: PointerEvent) {
		follower.cancel(event.timeStamp);
		wake();
	}

	// The mouse clicks, drags and hovers the page, and a press moves the keys to it.
	function mouseInput(event: MouseEvent) {
		// The page waits on its dialog, and a press beside it leaves your answer focused.
		if (pageDialog) return event.preventDefault();
		if (agentDrives || statePage || selectMenu || !viewer) return;
		const kind = event.type === "mousedown" ? "down" : event.type === "mouseup" ? "up" : "move";
		const held = event.buttons & 1 ? "left" : event.buttons & 4 ? "middle" : event.buttons & 2 ? "right" : "none";
		const button = kind === "move" ? held : MOUSE_BUTTONS[event.button];
		if (!button) return;
		if (kind === "down") {
			// Conduit keeps no selection or focus of its own from a press on the page. After a tap this focus
			// is still inside its gesture, the only time iOS raises the keyboard.
			event.preventDefault();
			keyboardInput?.focus({ preventScroll: true });
		}
		// A tap already clicked the page, so its trailing mouse events would click it twice.
		if (touch || event.timeStamp - touchEndedAt < COMPAT_MOUSE_MS) return;
		const point = pagePoint(event, kind === "up" || (kind === "move" && held !== "none"));
		if (point) viewer.pointer({ kind, ...point, button, clickCount: kind === "move" ? 0 : event.detail, modifiers: modifiers(event) });
	}

	function wheel(event: WheelEvent) {
		const point = agentDrives || statePage || selectMenu || pageDialog ? undefined : pagePoint(event);
		if (!point || !viewer) return;
		event.preventDefault();
		const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE_PX : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? surfaceHeight : 1;
		// Chromium and Firefox send a trackpad pinch as a wheel with ctrl held, its deltaY -100 ln(scale).
		if (event.ctrlKey) viewer.pinch({ ...point, scale: Math.exp((-event.deltaY * unit) / 100), source: "mouse" });
		else viewer.scroll(point.x, point.y, (event.deltaX * unit) / scale, (event.deltaY * unit) / scale, modifiers(event));
	}

	/** WebKit's GestureEvent, which TypeScript's DOM types leave out. */
	const isGesture = (event: Event): event is Event & ScreenPoint & { scale: number } => "scale" in event && "clientX" in event && "clientY" in event;

	// Safari sends a trackpad pinch as gesture events, each with its scale since the gesture began. It never zooms
	// conduit itself, and on a phone the fingers' pointers zoom the page instead.
	function safariPinch(node: HTMLElement) {
		const begin = (event: Event) => {
			event.preventDefault();
			gestureScale = 1;
		};
		const change = (event: Event) => {
			event.preventDefault();
			if (!isGesture(event)) return;
			const point = touch || agentDrives || statePage || selectMenu || pageDialog ? undefined : pagePoint(event);
			if (point && event.scale > 0) viewer?.pinch({ ...point, scale: event.scale / gestureScale, source: "mouse" });
			gestureScale = event.scale;
		};
		node.addEventListener("gesturestart", begin);
		node.addEventListener("gesturechange", change);
		return () => {
			node.removeEventListener("gesturestart", begin);
			node.removeEventListener("gesturechange", change);
		};
	}

	// Characters reach the page as text, so composed and pasted text arrive whole; other keys go as presses.
	// Every key stops here, so conduit's shortcuts don't fire while you type into the page.
	function keyDown(event: KeyboardEvent) {
		event.stopPropagation();
		if (selectMenu) return closeSelectMenu(event);
		if (agentDrives || !viewer || event.isComposing || COMPOSING_KEYS.has(event.key)) return;
		const command = (event.metaKey || event.ctrlKey) && !event.altKey;
		// The paste event carries the clipboard.
		if (command && event.key.toLowerCase() === "v") return;
		// A character goes as text unless a chord carries it; AltGr only picks the character.
		const chord = (event.metaKey || event.ctrlKey || event.altKey) && !event.getModifierState("AltGraph");
		// Space presses a select, button or checkbox, so it goes as text only into a field that takes typing.
		if (!chord && [...event.key].length === 1 && (event.key !== " " || slots.editableFocus?.focused)) return;
		event.preventDefault();
		if (command && event.key.toLowerCase() === "c") {
			copySelection(viewer);
			return;
		}
		heldKeys.set(event.code, event.key);
		viewer.key({ kind: "down", key: event.key, code: event.code, modifiers: modifiers(event) });
	}

	function keyUp(event: KeyboardEvent) {
		event.stopPropagation();
		if (heldKeys.delete(event.code)) viewer?.key({ kind: "up", key: event.key, code: event.code, modifiers: modifiers(event) });
	}

	function releaseKeys() {
		for (const [code, key] of heldKeys) viewer?.key({ kind: "up", key, code, modifiers: { alt: false, ctrl: false, meta: false, shift: false } });
		heldKeys.clear();
	}

	function typed(event: Event & { currentTarget: HTMLInputElement }) {
		if (event instanceof InputEvent && event.isComposing) return;
		if (!agentDrives && event instanceof InputEvent && event.inputType === "insertText" && event.data) viewer?.type(event.data);
		event.currentTarget.value = "";
	}

	function compose(event: CompositionEvent & { currentTarget: HTMLInputElement }) {
		if (agentDrives) return;
		const kind = event.type === "compositionstart" ? "start" : event.type === "compositionend" ? "end" : "update";
		viewer?.compose({ kind, text: event.data });
		if (kind === "end") event.currentTarget.value = "";
	}

	function paste(event: ClipboardEvent) {
		event.preventDefault();
		const text = event.clipboardData?.getData("text/plain");
		if (text && !agentDrives) viewer?.paste(text);
	}

	// The clipboard write starts inside the key press, which Safari requires, and resolves with the page's reply.
	function copySelection(attached: BrowserViewer) {
		const text = attached.copy().then((copied) => new Blob([copied], { type: "text/plain" }));
		void navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]).catch(toastFailure("Could not copy from the page"));
	}

	function closeSelectMenu(event: Event) {
		event.preventDefault();
		leaveSelectMenu(null);
	}

	// Choosing or closing hands your keys back to the page.
	function leaveSelectMenu(values: string[] | null) {
		if (selectMenu) viewer?.chooseOption({ selectId: selectMenu.selectId, values });
		keyboardInput?.focus({ preventScroll: true });
	}

	// Answering hands your keys back to the page; a phone raises its keyboard only for a field.
	function answerDialog(answer: Parameters<BrowserViewer["answerDialog"]>[0]) {
		viewer?.answerDialog(answer);
		if (!compact || wantsKeyboard) keyboardInput?.focus({ preventScroll: true });
	}

	// Fill takes the newest size any full view reported, so choosing it here reports this pane's again.
	function fillPane() {
		if (!tab) return;
		setBrowserViewport(tab.tabId, "fill");
		viewer?.reportSize(surfaceWidth, surfaceHeight);
	}

	function choosePreset(preset: keyof typeof BROWSER_VIEWPORT_PRESETS) {
		if (!tab) return;
		forgetPickedAddress();
		setBrowserViewport(tab.tabId, preset);
	}

	function navigate(to: Parameters<typeof navigateBrowserTab>[1]) {
		// A cross-origin frame can't be told to reload, only sent somewhere.
		if (itself && to === "reload") deviceFrame?.contentWindow?.location.replace(itself);
		else if (agentDrives) hintAt = Date.now();
		else if (tab) navigateBrowserTab(tab.tabId, to);
	}

	function editAddress() {
		if (agentDrives) hintAt = Date.now();
		else draft = address.url;
	}

	function submitAddress(event: SubmitEvent) {
		event.preventDefault();
		const typedUrl = draft?.trim();
		draft = undefined;
		if (!typedUrl) return;
		// A bare address opens like a browser's: plain http for this machine, https elsewhere.
		const scheme = /^(localhost|127\.|\[::1\])/i.test(typedUrl) ? "http" : "https";
		if (!agentDrives) forgetPickedAddress();
		navigate({ url: /^[a-z][a-z\d+.-]*:\/\//i.test(typedUrl) ? typedUrl : `${scheme}://${typedUrl}` });
	}

	function setAppearance(appearance: BrowserTabAppearance) {
		if (tab) void rpc("SetBrowserTabAppearance", { tabId: tab.tabId, appearance }).catch(toastFailure("Could not change the tab's appearance"));
	}

	function closeTab() {
		if (tab) void rpc("CloseBrowserTab", { tabId: tab.tabId }).catch(toastFailure("Could not close the tab"));
	}

	async function copyLink() {
		if (await copyToClipboard(address.url)) showToast("Link copied");
	}
</script>

{#snippet navButton(icon: string, label: string, to: "back" | "forward" | "reload", disabled = false)}
	<Button variant="toolbar" size="content" class="shrink-0 {compact ? 'size-[40px] rounded-[10px]' : 'size-7 rounded-md @max-[380px]:hidden'}" iconOnly {icon} iconSize={compact ? 19 : 15} ariaLabel={label} title={label} {disabled} onclick={() => navigate(to)} />
{/snippet}

{#snippet deviceButtons(icon: "smartphone" | "monitor")}
	{@const button = compact ? "size-[40px] shrink-0 rounded-[10px]" : "size-7 shrink-0 rounded-md"}
	{@const loadsHere = here || itself || needsGate}
	{#if loadsHere}
		{@const ready = !!(here || itself)}
		<Button variant="toolbar" size="content" class="{button} aria-pressed:bg-accent/16 aria-pressed:text-accent {ready ? '' : 'opacity-45'}" iconOnly {icon} iconSize={compact ? 19 : 15} ariaLabel="This device" title={ready ? "This device" : "Turn on Tailscale serve in Settings"} aria-pressed={!!itself} onclick={toggleDevice} />
	{/if}
	<!-- On the desktop the ⋮ menu opens the rest, which leaves the address room. -->
	{#if outside && (compact || !loadsHere)}
		<Button href={outside} target="_blank" rel="noopener noreferrer" variant="toolbar" size="content" class={button} iconOnly icon="external-link" iconSize={compact ? 18 : 15} ariaLabel="Open in browser" title="Open in browser" />
	{/if}
{/snippet}

<div class="relative flex min-h-0 min-w-0 flex-1 flex-col" style:--agent={agentColor(sessionDriver)}>
	<!-- Holds the keys while you type into the page. On the phone it's focused while the page's field is, so the
	     keyboard comes up; 16px keeps iOS from zooming. -->
	<TextInput bind:element={keyboardInput} chrome="bare" size="content" data-testid="browser-keyboard" aria-label="Type into the page" tabindex={-1} autocomplete="off" autocapitalize="off" spellcheck="false" class="pointer-events-none absolute top-0 left-0 size-px text-[16px] opacity-0" onkeydown={keyDown} onkeyup={keyUp} onblur={releaseKeys} oninput={typed} oncompositionstart={compose} oncompositionupdate={compose} oncompositionend={compose} onpaste={paste} />
	{#if compact}
		<div class="relative flex h-[48px] shrink-0 items-center gap-[6px] border-b border-border-subtle bg-bg-surface pr-[4px] pl-[10px]">
			<h2 class="m-0 min-w-0 flex-1 truncate text-[15px] font-semibold text-text">Browser</h2>
			{#if tab && driver}<BrowserDriverToggle tabId={tab.tabId} {driver} compact />{/if}
			<BrowserTabCount class="size-[40px] rounded-[10px]" />
			<Button data-testid="browser-close" variant="toolbar" size="content" tone="dimmer" hoverFill="overlay" class="size-[40px] shrink-0 rounded-[10px]" iconOnly icon="x" iconSize={20} ariaLabel="Close Browser" title="Close Browser" onclick={() => onClose?.()} />
		</div>
	{/if}
	{#if tab && driver}
		<div class="@container flex shrink-0 items-center gap-[2px] border-b border-border-subtle bg-bg-surface px-1.5 {compact ? 'h-[50px]' : 'h-10'}">
			{@render navButton("arrow-left", "Back", "back", !!itself || !slots.navigation?.canGoBack)}
			{#if !compact}
				{@render navButton("arrow-right", "Forward", "forward", !!itself || !slots.navigation?.canGoForward)}
				{@render navButton("rotate-cw", "Reload", "reload")}
			{/if}
			<form data-testid="browser-address" title={address.url} class="mx-1 flex min-w-0 flex-1 items-center overflow-hidden whitespace-nowrap bg-chip font-mono text-text-dimmer {compact ? 'h-[36px] gap-[8px] rounded-[10px] px-[12px] text-[13px]' : 'h-7 gap-1.5 rounded-lg px-2.5 text-[11.5px]'}" onsubmit={submitAddress}>
				<Icon name="globe" size={compact ? 15 : 13} />
				{#if draft === undefined}
					<Button variant="ghost" size="content" layout="flow" tone="inherit" hoverFill="none" ariaLabel="Address" class="min-w-0 flex-1 truncate text-left" onclick={editAddress}><span class="text-text">{address.host}</span>{address.rest}</Button>
				{:else}
					<!-- Escape stops here, so it puts the address back without closing anything around it. -->
					<TextInput bind:value={draft} chrome="bare" size="content" autofocus aria-label="Address" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" class="min-w-0 flex-1 text-text {compact ? 'text-[16px]' : ''}" onfocus={(event) => event.currentTarget.select()} onblur={() => (draft = undefined)} onkeydown={(event) => { if (event.key === "Escape") { event.stopPropagation(); draft = undefined; } }} />
				{/if}
			</form>
			{#if compact}
				{@render navButton("rotate-cw", "Reload", "reload")}
				{@render deviceButtons("smartphone")}
			{:else}
				{@render deviceButtons("monitor")}
				<BrowserDriverToggle tabId={tab.tabId} {driver} />
				<Menu ariaLabel="Viewport" align="end">
					{#snippet trigger({ props })}
						<Button {...props} variant="toolbar" size="content" class="size-7 shrink-0 rounded-md data-[state=open]:bg-accent/16 data-[state=open]:text-accent" iconOnly icon="monitor-smartphone" iconSize={15} ariaLabel="Viewport" title="Viewport" data-testid="browser-viewport" />
					{/snippet}
					<MenuGroup label="Viewport">
						<MenuRadioGroup value={viewportPick(tab.viewport)}>
							<MenuRadioItem value="fill" indicatorPosition="leading" onselect={fillPane}>Fill the pane</MenuRadioItem>
							{#each PRESETS as [preset, label] (preset)}
								{@const size = BROWSER_VIEWPORT_PRESETS[preset]}
								<MenuRadioItem value={preset} indicatorPosition="leading" onselect={() => choosePreset(preset)}>{label}<small class="ml-3 font-mono text-[11px] text-text-dimmer">{size.width} × {size.height}</small></MenuRadioItem>
							{/each}
						</MenuRadioGroup>
					</MenuGroup>
				</Menu>
				<Menu ariaLabel="Tab actions" align="end">
					{#snippet trigger({ props })}
						<Button {...props} variant="toolbar" size="content" class="size-7 shrink-0 rounded-md data-[state=open]:bg-accent/16 data-[state=open]:text-accent" iconOnly icon="ellipsis-vertical" iconSize={15} ariaLabel="Tab actions" title="Tab actions" data-testid="browser-more" />
					{/snippet}
					<MenuItem href={outside ?? address.url} target="_blank" rel="noopener noreferrer"><Icon name="external-link" size={13} />Open in new tab</MenuItem>
					<MenuItem onselect={copyLink}><Icon name="copy" size={13} />Copy link</MenuItem>
					<MenuSeparator />
					<MenuGroup label="Appearance">
						<MenuRadioGroup value={tab.appearance}>
							{#each APPEARANCES as [appearance, label] (appearance)}
								<MenuRadioItem value={appearance} indicatorPosition="leading" onselect={() => setAppearance(appearance)}>{label}</MenuRadioItem>
							{/each}
						</MenuRadioGroup>
					</MenuGroup>
					<MenuSeparator />
					<MenuCheckboxItem checked={streamStats.on} onselect={() => (streamStats.on = !streamStats.on)} data-testid="browser-stats-toggle">Stream stats</MenuCheckboxItem>
					<MenuSeparator />
					<MenuItem onselect={closeTab}><Icon name="x" size={13} />Close tab</MenuItem>
				</Menu>
			{/if}
		</div>
		{#if itself}
			<!-- The page itself, so this device scrolls it natively. The page can't move conduit off its own
			     address. White under it, as in a tab of its own, for pages that set no background. A frame per
			     tab, so two tabs at one address don't share a page. -->
			{#key tabId}
				<iframe bind:this={deviceFrame} data-testid="browser-device" src={itself} title={slots.navigation?.title ?? tab.title} referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-storage-access-by-user-activation" style:color-scheme={tab.appearance === "page" ? undefined : tab.appearance === "follow" ? themeState.resolved : tab.appearance} class="min-h-0 w-full flex-1 border-0 bg-white"></iframe>
			{/key}
		{:else}
		<!-- Touch here drives the remote page; its controls live in the frame, not the DOM. -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div data-testid="browser-surface" bind:this={surface} {@attach safariPinch} class="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-bg" class:touch-none={!agentDrives && !statePage} bind:clientWidth={surfaceWidth} bind:clientHeight={surfaceHeight} onpointerdown={pointerDown} onpointermove={touchMove} onpointerup={touchUp} onpointercancel={touchCancel} onmousedown={mouseInput} onmousemove={mouseInput} onmouseup={mouseInput} onwheel={wheel} oncontextmenu={(event) => {
				if (!agentDrives && !statePage) event.preventDefault();
			}}>
			{#if frame && scale > 0}
				<div bind:this={frameBox} class="relative shrink-0 {statePage?.overlay ? 'opacity-45 [filter:saturate(.4)_blur(1.5px)]' : ''}" style:width={`${frame.width * scale}px`} style:height={`${frame.height * scale}px`} style:transform={pan > 0 ? `translateY(${-pan}px)` : undefined}>
					<canvas bind:this={canvas} data-testid="browser-frame" aria-label={slots.navigation?.title ?? tab.title} class="block size-full select-none"></canvas>
					{#if selectMenu}
						{@const menu = selectMenu}
						<BrowserSelectMenu {menu} {scale} pageHeight={frame.height} onchoose={(values) => leaveSelectMenu([...values])} oncancel={() => leaveSelectMenu(null)} />
					{/if}
					{#if agentDrives && slots.agentPointer}
						<span data-testid="browser-agent-pointer" aria-hidden="true" class="pointer-events-none absolute -translate-x-[4px] -translate-y-[4px] text-(--agent) drop-shadow-sm [&_path]:fill-bg" style:left={`${slots.agentPointer.x * scale}px`} style:top={`${slots.agentPointer.y * scale}px`}><Icon name="mouse-pointer-2" size={22} /></span>
					{/if}
				</div>
			{/if}
			{#if statePage}
				<BrowserStatePage {...statePage} />
			{:else if !frame}
				<div data-testid="browser-loading" class="absolute inset-0 bg-bg-alt">
					<span class="absolute bottom-0 left-0 rounded-tr-[7px] bg-bg-alt px-[9px] py-[3px] text-[11.5px] text-text-muted inset-ring inset-ring-border-subtle">Waiting for {address.host}…</span>
				</div>
			{/if}
			{#if pageDialog}
				{#key pageDialog.dialogId}
					{@const dialog = pageDialog}
					<BrowserPageDialog {dialog} host={address.host} {agentDrives} {agentLabel} agentLogo={agent?.logo ?? "bot"} onanswer={(answer) => answerDialog({ dialogId: dialog.dialogId, ...answer })} ontakecontrol={() => switchBrowserDriver(tab.tabId, driver)} />
				{/key}
			{/if}
			{#if hintAt && agentDrives}
				<div role="status" data-testid="browser-hint" class="pointer-events-none z-[var(--z-popover)] rounded-lg border border-border bg-popover-bg shadow-dropdown absolute top-1.5 px-2 py-1.5 text-xs text-text {compact ? 'right-2' : 'right-[60px]'}">{driverStatus}. Use <b class="font-semibold">{driverAction}</b> to use the page.</div>
			{/if}
			{#if viewer?.statsOn && slots.stats}
				<BrowserStreamStats stats={slots.stats} />
			{/if}
			<div data-testid="browser-ring" data-driver={driver.driver} aria-hidden="true" class="pointer-events-none absolute inset-0 inset-ring-2 {agentDrives ? 'inset-ring-(--agent)/75' : 'inset-ring-accent/75'}"></div>
		</div>
		{/if}
	{:else}
		<div class="relative min-h-0 flex-1">{#if statePage}<BrowserStatePage {...statePage} />{/if}</div>
	{/if}
</div>
