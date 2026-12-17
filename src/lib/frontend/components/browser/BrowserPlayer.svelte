<!-- The session's Browser Tab floating over its chat while no Browser view shows it (V2, V10). It drags to any
     corner. On the phone a tap docks it above the composer (V11). A mini viewer scales the frame and never reports
     a size, so the tab keeps its own. -->
<script lang="ts">
	import { Portal } from "bits-ui";
	import { agentColor, browserPlayer, BrowserViewer, driverStatusLabel, minimisedPlayers, pageTapY, selectedBrowserTab } from "../../stores/browser-tabs.svelte.js";
	import { isProcessing } from "../../stores/chat.svelte.js";
	import { ScrollFollower } from "../../stores/scroll-follower.js";
	import { getSessionDriver } from "../../stores/discovery.svelte.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { getProviderPresentation } from "../../utils/provider-presentation.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import TextInput from "../ui/TextInput.svelte";
	import { activeSessionView, showBrowserView } from "../layout/session-views.js";
	import BrowserDriverToggle from "./BrowserDriverToggle.svelte";

	/** How far a finger moves before a tap becomes a drag. */
	const TAP_SLOP_PX = 8;
	/** How far down the dock is pulled before it floats again. */
	const SWIPE_DOWN_PX = 48;
	const HINT_MS = 3000;

	const compact = $derived(sessionViewState.compact);
	const sessionId = $derived(sessionState.currentId);
	const tab = $derived(selectedBrowserTab(sessionId));
	const tabId = $derived(tab?.tabId);
	const sessionDriver = $derived(getSessionDriver(sessionId ?? ""));
	const agent = $derived(getProviderPresentation(sessionDriver));
	// Phones float it over chat only; the desktop floats it whenever the pane shows something else.
	const shown = $derived(!!tabId && !!sessionId && !minimisedPlayers.has(sessionId) && (compact ? activeSessionView() === "chat" : sessionViewState.rightPaneView !== "browser"));
	// The keyboard needs the room, so the dock floats at the top while it is up and docks again once it closes (V13).
	const docked = $derived(compact && browserPlayer.docked && !sessionViewState.keyboardOpen);
	// However the phone's full view opened, leaving it floats the tab again, even if it came from the dock.
	$effect(() => {
		if (compact && activeSessionView() === "browser") browserPlayer.docked = false;
	});
	const corner = $derived(compact && browserPlayer.docked && sessionViewState.keyboardOpen ? `top-${browserPlayer.corner.split("-")[1]}` : browserPlayer.corner);

	/** Set by your tap on the dock's page: the field focus the page had reported before it. */
	let tapped = $state<{ focus: BrowserViewer["slots"]["editableFocus"] }>();
	/** Whether the dock's stand-in input holds your keys, which go out on the dock's stream until the full view takes them. */
	let holdsKeys = $state(false);
	// A tap that opened the full view keeps watching until the page says what it focused and the full view has your keys.
	const watching = $derived(shown || !!tapped || holdsKeys);
	let viewer = $state<BrowserViewer>();
	$effect(() => {
		if (!watching || !tabId) return;
		const attached = new BrowserViewer(tabId, "mini");
		viewer = attached;
		return () => {
			attached.close();
			viewer = undefined;
			cancelAnimationFrame(refreshing);
			refreshing = 0;
			follower = new ScrollFollower({ predict: false });
		};
	});
	const slots = $derived(viewer?.slots ?? {});
	// The tab list and the stream both echo a switch; the higher epoch is the newer.
	const driver = $derived(tab && (slots.driver && slots.driver.epoch >= tab.driverEpoch ? slots.driver : { driver: tab.driver, epoch: tab.driverEpoch }));
	const agentDrives = $derived(driver?.driver === "agent");
	const frame = $derived(slots.frame);

	let player = $state<HTMLDivElement>();
	/** A press on the player; `onPage` when it began on the dock's page, which a pan scrolls rather than moves, and
	 *  `caught` when it stopped the page gliding, so it taps nothing. */
	let drag = $state<{ pointerId: number; startX: number; startY: number; x: number; y: number; moved: boolean; onPage: boolean; caught: boolean }>();
	/** Set when a drag ends, so the click that follows doesn't dock the tab. */
	let dragged = false;

	// The dock's page area fits the frame's width, so the page's edges show, and shows a slice of its height.
	let pageArea = $state<HTMLDivElement>();
	let pageWidth = $state(0);
	let pageHeight = $state(0);
	const fit = $derived(frame && frame.width > 0 ? { scale: pageWidth / frame.width } : undefined);
	/** How far down the tab's viewport the slice starts, in page pixels, kept inside the frame as it resizes. */
	let cropTop = $state(0);
	const maxCrop = $derived(frame && fit ? Math.max(0, frame.height - pageHeight / fit.scale) : 0);
	const crop = $derived(Math.min(cropTop, maxCrop));
	/** Moves the slice down the tab's screen with your finger, then wheels the page once it reaches the bottom, and
	 *  glides after a flick. */
	let follower = new ScrollFollower({ predict: false });
	/** The page scroll of the frame the dock shows, and where the follower's wheel steps land. */
	let shownY = 0;
	let wheelAt = { x: 0, y: 0 };
	let sideways = 0;
	let refreshing = 0;
	// Handing the page to the agent stops your glide where it is.
	$effect(() => {
		if (!agentDrives) return;
		follower.cancel(performance.now());
		wake();
	});

	// The slice moves with the frame it's drawn on, so it waits for that frame to load.
	function frameLoaded() {
		if (!frame) return;
		shownY = frame.scrollY;
		follower.seen(performance.now(), frame, maxCrop);
		wake();
	}

	function wake() {
		if (!refreshing) refreshing = requestAnimationFrame(refresh);
	}

	function refresh(at: number) {
		refreshing = 0;
		const tick = follower.tick(at);
		cropTop = Math.max(0, tick.view - shownY);
		if (tick.step || sideways) viewer?.scroll(wheelAt.x, wheelAt.y, sideways, tick.step);
		sideways = 0;
		if (follower.busy) wake();
	}
	/** When you last tapped the dock's page while the agent drives. */
	let hintAt = $state(0);
	$effect(() => {
		if (!hintAt) return;
		const timer = setTimeout(() => (hintAt = 0), HINT_MS);
		return () => clearTimeout(timer);
	});
	/** Holds the keys from a tap on a field until the full view's own input takes them. */
	let keys = $state<HTMLInputElement>();
	// The full view loads and attaches before its input takes the keys, so what you type meanwhile goes from here.
	function typedEarly(event: Event & { currentTarget: HTMLInputElement }) {
		if (!agentDrives && event instanceof InputEvent && event.inputType === "insertText" && event.data) viewer?.type(event.data);
		event.currentTarget.value = "";
	}
	// A tap that focuses a page field opens the full view, where the page has room above the keyboard (V12).
	$effect(() => {
		const focus = slots.editableFocus;
		if (!tapped || focus === tapped.focus) return;
		tapped = undefined;
		if (focus?.focused && !agentDrives) showBrowserView();
		// The tap looked like it hit a field but focused none, so the keyboard it raised goes.
		else keys?.blur();
	});

	function dragStart(event: PointerEvent) {
		if (event.button !== 0 || (event.target as Element).closest("button:not([data-player-open])")) return;
		dragged = false;
		const onPage = docked && !!(event.target as Element).closest("[data-testid=browser-dock-page]");
		// The tap's follow-up mousedown would take focus from the input holding iOS's keyboard.
		if (onPage) event.preventDefault();
		drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: 0, y: 0, moved: false, onPage, caught: onPage && !agentDrives && !!fit && follower.press(event.timeStamp, event.clientY / fit.scale) };
		if (onPage) wheelAt = pagePoint(event, true) ?? wheelAt;
	}

	function dragMove(event: PointerEvent) {
		if (event.pointerId !== drag?.pointerId) return;
		const x = event.clientX - drag.startX;
		const y = event.clientY - drag.startY;
		if (!drag.moved && Math.hypot(x, y) < TAP_SLOP_PX) return;
		// Until the first move, `x` and `y` are 0, so the pan counts from where the finger went down.
		if (drag.onPage) panPage(drag.x - x, event);
		drag = { ...drag, x, y, moved: true };
	}

	/** The floating player snaps to the corner nearest where you let go. A swipe down its header floats the dock again,
	 *  and a tap on its page goes to the page. */
	function dragEnd(event: PointerEvent) {
		if (event.pointerId !== drag?.pointerId) return;
		const { moved, y, onPage, caught } = drag;
		drag = undefined;
		if (onPage) {
			follower.lift(event.timeStamp);
			wake();
		}
		if (docked) {
			if (!moved && onPage && !caught) tapPage(event);
			else if (!onPage && y >= SWIPE_DOWN_PX) browserPlayer.docked = false;
			return;
		}
		const area = player?.parentElement?.getBoundingClientRect();
		const box = player?.getBoundingClientRect();
		if (moved && area && box) {
			const vertical = box.top + box.height / 2 < area.top + area.height / 2 ? "top" : "bottom";
			const horizontal = box.left + box.width / 2 < area.left + area.width / 2 ? "left" : "right";
			browserPlayer.corner = `${vertical}-${horizontal}`;
			dragged = true;
		}
	}

	/** The event's point on the page, or none off the frame unless `clamp` pulls it to the frame's edge. */
	function pagePoint(event: PointerEvent, clamp = false) {
		const box = pageArea?.getBoundingClientRect();
		if (!box || !fit || !frame) return undefined;
		const x = (event.clientX - box.left) / fit.scale;
		const y = (event.clientY - box.top) / fit.scale + crop;
		if (clamp) return { x: Math.min(frame.width, Math.max(0, x)), y: Math.min(frame.height, Math.max(0, y)) };
		return x >= 0 && y >= 0 && x <= frame.width && y <= frame.height ? { x, y } : undefined;
	}

	// Touching the page never takes control: while the agent drives it sends nothing and says where the switch is.
	function tapPage(event: PointerEvent) {
		if (!viewer || !tabId) return;
		if (agentDrives) {
			hintAt = Date.now();
			return;
		}
		const point = pagePoint(event);
		if (!point) return;
		const { x, y } = point;
		tapped = { focus: slots.editableFocus };
		pageTapY.set(tabId, y);
		viewer.tap(x, y);
		// iOS raises the keyboard only for focus inside a gesture, so a tap on a field takes it here, before the page
		// says it focused, and opens the full view, whose input takes it over.
		if (!viewer.fieldAt(x, y)) return;
		keys?.focus({ preventScroll: true });
		showBrowserView();
	}

	/** A pan on the dock's page moves the slice, then scrolls the page by the rest, so it reaches the page's either end.
	 *  `dx` is the finger's sideways move since the last one. */
	function panPage(dx: number, event: PointerEvent) {
		if (agentDrives) {
			hintAt ||= Date.now();
			return;
		}
		if (!fit) return;
		// A busy refresh merges moves into one event, and a lift's speed needs each (Safari 18.2+ lists them).
		const merged = "getCoalescedEvents" in event ? event.getCoalescedEvents() : [];
		for (const moved of merged.length > 0 ? merged : [event]) follower.move(moved.timeStamp, moved.clientY / fit.scale);
		sideways += dx / fit.scale;
		wake();
	}

	function dock() {
		if (!dragged) browserPlayer.docked = true;
	}
</script>

<!-- A drag follows the pointer anywhere, since it leaves the player's header on the first move. -->
<svelte:window onpointermove={dragMove} onpointerup={dragEnd} onpointercancel={dragEnd} />

<!-- In the body: the full view a field tap opens makes the chat inert, and losing focus would drop iOS's keyboard. -->
{#if compact}
	<Portal><TextInput bind:element={keys} chrome="bare" size="content" data-testid="browser-dock-keys" aria-hidden="true" tabindex={-1} autocomplete="off" autocapitalize="off" spellcheck="false" class="pointer-events-none fixed top-0 left-0 size-px text-[16px] opacity-0" oninput={typedEarly} onfocus={() => (holdsKeys = true)} onblur={() => (holdsKeys = false)} /></Portal>
{/if}

{#if shown && tab && driver && sessionId && docked}
	<!-- In the flow above the composer, so the transcript ends where the dock starts. -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		bind:this={player}
		data-testid="browser-dock"
		data-driver={driver.driver}
		class="relative mx-[8px] mb-[4px] flex shrink-0 touch-none flex-col overflow-hidden rounded-[14px] bg-bg-surface shadow-[0_0_0_1px_var(--color-border-chip),var(--shadow-island)] select-none"
		style:--agent={agentColor(sessionDriver)}
		style:translate={drag?.moved && !drag.onPage ? `0 ${Math.max(0, drag.y)}px` : undefined}
		onpointerdown={dragStart}
	>
		<span aria-hidden="true" class="absolute top-[6px] left-1/2 h-[4px] w-[36px] -translate-x-1/2 rounded-full bg-border"></span>
		<div class="flex h-[62px] shrink-0 items-center gap-[8px] pt-[8px] pr-[6px] pl-[14px]">
			{#if agentDrives}<i aria-hidden="true" class="size-2 shrink-0 rounded-full bg-(--agent)"></i>{/if}
			<span class="min-w-0 flex-1 truncate text-[15px] font-semibold text-text">{tab.title || tab.url}</span>
			<BrowserDriverToggle tabId={tab.tabId} {driver} compact />
			<Button data-testid="browser-dock-expand" variant="toolbar" size="content" tone="dimmer" hoverFill="overlay" class="size-[40px] shrink-0 rounded-[10px]" iconOnly icon="maximize-2" iconSize={18} ariaLabel="Expand the Browser" title="Expand the Browser" onclick={showBrowserView} />
		</div>
		<div bind:this={pageArea} data-testid="browser-dock-page" class="relative h-[240px] w-full shrink-0 overflow-hidden bg-bg" bind:clientWidth={pageWidth} bind:clientHeight={pageHeight}>
			{#if frame}<img data-testid="browser-player-frame" src={frame.src} alt={slots.navigation?.title ?? tab.title} draggable="false" class="block h-auto w-full" onload={frameLoaded} style:translate={fit && crop ? `0 ${-crop * fit.scale}px` : undefined} />{/if}
			{#if agentDrives && slots.agentPointer && fit}
				<span aria-hidden="true" class="pointer-events-none absolute -translate-x-[4px] -translate-y-[4px] text-(--agent) drop-shadow-sm [&_path]:fill-bg" style:left={`${slots.agentPointer.x * fit.scale}px`} style:top={`${(slots.agentPointer.y - crop) * fit.scale}px`}><Icon name="mouse-pointer-2" size={20} /></span>
			{/if}
			{#if hintAt && agentDrives}
				<div role="status" data-testid="browser-dock-hint" class="pointer-events-none absolute top-[8px] right-[8px] left-[8px] rounded-lg border border-border bg-popover-bg px-2 py-1.5 text-xs text-text shadow-dropdown">{driverStatusLabel(true, agent?.label ?? "The agent", isProcessing())}. Use <b class="font-semibold">Take control</b> to use the page.</div>
			{/if}
			<span aria-hidden="true" class="pointer-events-none absolute inset-0 inset-ring-2 {agentDrives ? 'inset-ring-(--agent)/75' : 'inset-ring-accent/75'}"></span>
		</div>
	</div>
{:else if shown && tab && driver && sessionId}
	{@const [vertical, horizontal] = corner.split("-")}
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		bind:this={player}
		data-testid="browser-player"
		data-corner={corner}
		data-driver={driver.driver}
		class="absolute z-[var(--z-dropdown)] flex flex-col overflow-hidden rounded-[12px] bg-bg-surface shadow-[0_0_0_1px_var(--color-border-chip),var(--shadow-island)] {compact ? 'h-[118px] w-[168px] touch-none' : 'w-[320px]'} {vertical === 'top' ? 'top-[calc(var(--phone-chrome-clearance,0px)+12px)]' : 'bottom-[12px]'} {horizontal === 'left' ? 'left-[12px]' : 'right-[12px]'} {drag?.moved ? 'cursor-grabbing' : ''}"
		style:--agent={agentColor(sessionDriver)}
		style:translate={drag?.moved ? `${drag.x}px ${drag.y}px` : undefined}
		onpointerdown={compact ? dragStart : undefined}
	>
		{#if !compact}
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div class="flex h-[30px] shrink-0 cursor-grab touch-none items-center select-none gap-[6px] border-b border-border-subtle pr-[4px] pl-[9px] text-xs font-medium whitespace-nowrap text-text" onpointerdown={dragStart}>
				{#if agentDrives}<i aria-hidden="true" class="size-1.5 shrink-0 rounded-full bg-(--agent)"></i>{/if}
				<span class="min-w-0 flex-1 truncate">{tab.title || tab.url}</span>
				<Button data-testid="browser-player-open" variant="toolbar" size="content" tone="dimmer" class="size-[22px] shrink-0 rounded-md" iconOnly icon="panel-right" iconSize={12} ariaLabel="Show in the pane" title="Show in the pane" onclick={showBrowserView} />
				<Button data-testid="browser-player-minimise" variant="toolbar" size="content" tone="dimmer" class="size-[22px] shrink-0 rounded-md" iconOnly icon="minus" iconSize={13} ariaLabel="Minimise" title="Minimise" onclick={() => minimisedPlayers.add(sessionId)} />
			</div>
		{/if}
		<div data-testid="browser-player-viewport" class="relative w-full overflow-hidden bg-bg {compact ? 'h-full' : 'h-[200px] shrink-0'}">
			{#if frame}<img data-testid="browser-player-frame" src={frame.src} alt={slots.navigation?.title ?? tab.title} draggable="false" class="block size-full object-cover object-top select-none" />{/if}
			<span aria-hidden="true" class="pointer-events-none absolute inset-0 inset-ring-2 {agentDrives ? 'inset-ring-(--agent)/75' : 'inset-ring-accent/75'}"></span>
		</div>
		{#if compact}
			<Button data-player-open data-testid="browser-player-open" variant="toolbar" size="content" tone="inherit" hoverFill="none" class="absolute inset-0 rounded-none" ariaLabel="Dock above the composer" onclick={dock} />
			<span data-testid="browser-player-driver" class="pointer-events-none absolute bottom-[6px] left-[6px] flex h-[20px] items-center gap-[4px] rounded-[6px] px-[6px] text-[10.5px] leading-[20px] font-semibold text-white [&_g]:fill-current {agentDrives ? 'bg-(--agent)' : 'bg-accent'}">
				<Icon name={agentDrives ? (agent?.logo ?? "bot") : "hand"} size={10} />{agentDrives ? (agent?.label ?? "Agent") : "You"}
			</span>
			<Button data-testid="browser-player-minimise" variant="toolbar" size="content" tone="inherit" hoverFill="none" class="absolute top-[6px] right-[6px] size-[24px] rounded-full bg-glass text-text shadow-[0_0_0_1px_var(--color-border-chip)] backdrop-blur-[8px]" iconOnly icon="minus" iconSize={13} ariaLabel="Minimise" title="Minimise" onclick={() => minimisedPlayers.add(sessionId)} />
		{:else}
			<div class="flex h-[38px] shrink-0 items-center border-t border-border-subtle bg-bg-raised px-[5px]">
				<BrowserDriverToggle tabId={tab.tabId} {driver} />
			</div>
		{/if}
	</div>
{/if}
