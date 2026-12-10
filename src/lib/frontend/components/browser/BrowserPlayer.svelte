<!-- The session's Browser Tab floating over its chat while no Browser view shows it (V2, V10). It drags to any
     corner. A mini viewer scales the frame and never reports a size, so the tab keeps its own. -->
<script lang="ts">
	import { agentColor, browserPlayer, BrowserViewer, minimisedPlayers, selectedBrowserTab } from "../../stores/browser-tabs.svelte.js";
	import { getSessionDriver } from "../../stores/discovery.svelte.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { getProviderPresentation } from "../../utils/provider-presentation.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import { activeSessionView, showBrowserView } from "../layout/session-views.js";
	import BrowserDriverToggle from "./BrowserDriverToggle.svelte";

	/** How far a finger moves before a tap becomes a drag. */
	const TAP_SLOP_PX = 8;

	const compact = $derived(sessionViewState.compact);
	const sessionId = $derived(sessionState.currentId);
	const tab = $derived(selectedBrowserTab(sessionId));
	const tabId = $derived(tab?.tabId);
	const sessionDriver = $derived(getSessionDriver(sessionId ?? ""));
	const agent = $derived(getProviderPresentation(sessionDriver));
	// Phones float it over chat only; the desktop floats it whenever the pane shows something else.
	const shown = $derived(!!tabId && !!sessionId && !minimisedPlayers.has(sessionId) && (compact ? activeSessionView() === "chat" : sessionViewState.rightPaneView !== "browser"));

	let viewer = $state<BrowserViewer>();
	$effect(() => {
		if (!shown || !tabId) return;
		const attached = new BrowserViewer(tabId, "mini");
		viewer = attached;
		return () => {
			attached.close();
			viewer = undefined;
		};
	});
	const slots = $derived(viewer?.slots ?? {});
	// The tab list and the stream both echo a switch; the higher epoch is the newer.
	const driver = $derived(tab && (slots.driver && slots.driver.epoch >= tab.driverEpoch ? slots.driver : { driver: tab.driver, epoch: tab.driverEpoch }));
	const agentDrives = $derived(driver?.driver === "agent");

	let player = $state<HTMLDivElement>();
	let drag = $state<{ pointerId: number; startX: number; startY: number; x: number; y: number; moved: boolean }>();
	/** Set when a drag ends, so the click that follows doesn't open the tab. */
	let dragged = false;

	function dragStart(event: PointerEvent) {
		if (event.button !== 0 || (event.target as Element).closest("button:not([data-player-open])")) return;
		dragged = false;
		drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: 0, y: 0, moved: false };
	}

	function dragMove(event: PointerEvent) {
		if (event.pointerId !== drag?.pointerId) return;
		const x = event.clientX - drag.startX;
		const y = event.clientY - drag.startY;
		if (!drag.moved && Math.hypot(x, y) < TAP_SLOP_PX) return;
		drag = { ...drag, x, y, moved: true };
	}

	/** Snaps to the corner nearest where you let go. */
	function dragEnd(event: PointerEvent) {
		if (event.pointerId !== drag?.pointerId) return;
		const area = player?.parentElement?.getBoundingClientRect();
		const box = player?.getBoundingClientRect();
		if (drag.moved && area && box) {
			const vertical = box.top + box.height / 2 < area.top + area.height / 2 ? "top" : "bottom";
			const horizontal = box.left + box.width / 2 < area.left + area.width / 2 ? "left" : "right";
			browserPlayer.corner = `${vertical}-${horizontal}`;
			dragged = true;
		}
		drag = undefined;
	}

	function open() {
		if (!dragged) showBrowserView();
	}
</script>

<!-- A drag follows the pointer anywhere, since it leaves the player's header on the first move. -->
<svelte:window onpointermove={dragMove} onpointerup={dragEnd} onpointercancel={dragEnd} />

{#if shown && tab && driver && sessionId}
	{@const [vertical, horizontal] = browserPlayer.corner.split("-")}
	{@const frame = slots.frame}
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		bind:this={player}
		data-testid="browser-player"
		data-corner={browserPlayer.corner}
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
			{#if frame}<img data-testid="browser-player-frame" src={`data:image/jpeg;base64,${frame.data}`} alt={slots.navigation?.title ?? tab.title} draggable="false" class="block size-full object-cover object-top select-none" />{/if}
			<span aria-hidden="true" class="pointer-events-none absolute inset-0 inset-ring-2 {agentDrives ? 'inset-ring-(--agent)/75' : 'inset-ring-accent/75'}"></span>
		</div>
		{#if compact}
			<Button data-player-open data-testid="browser-player-open" variant="toolbar" size="content" tone="inherit" hoverFill="none" class="absolute inset-0 rounded-none" ariaLabel="Open the Browser" onclick={open} />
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
