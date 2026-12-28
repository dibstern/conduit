<!-- The media viewer's page mode: a fresh frame of a card's page route, laid out
     again at the viewer's width. Zoom scales that layout on desktop; a phone
     shows it as a full screen sheet. Like the card's, the frame never gets
     allow-same-origin: it reports its size, and passes on the reader's link
     and image clicks and conduit's keys. -->
<script lang="ts">
	import { Schema } from "effect";
	import { PAGE_HOST_CONTEXT_CHANGED_METHOD, PageSizeChangedSchema } from "../../../contracts/page.js";
	import {
		PAGE_CARD_DEFAULT_HEIGHT_PX,
		PAGE_FRAME_MAX_HEIGHT_PX,
		PAGE_VIEWER_ZOOM_MAX,
		PAGE_VIEWER_ZOOM_MIN,
		PAGE_VIEWER_ZOOM_STEP,
	} from "../../../contracts/page-constants.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { themeState } from "../../stores/theme.svelte.js";
	import { closeMediaViewer, getMediaViewerOpener } from "../../stores/ui.svelte.js";
	import { watchPage, type MediaResource } from "../../transport/environment-resources.js";
	import { actOnReaderMessage } from "../../utils/page-frame.js";
	import Button from "../ui/Button.svelte";

	let {
		src,
		title,
		sessionId,
		resource,
	}: { resource?: MediaResource | undefined; src: string; title: string; sessionId: string | undefined } = $props();

	const isSizeChanged = Schema.is(PageSizeChangedSchema);
	// design-token-waiver: controls on the media viewer's fixed dark backdrop, which does not follow the runtime theme; --overlay-rgb flips to black in light themes and would make this hover tint vanish.
	const scrimHover = "text-white hover:bg-white/25";

	let frame = $state<HTMLIFrameElement | null>(null);
	/** The theme in the frame's URL, read once: changing the URL would navigate the frame. */
	const loadTheme = themeState.resolved;
	/** The page's own height at the viewer's width; the frame always matches it. */
	let height = $state(PAGE_CARD_DEFAULT_HEIGHT_PX);
	let loaded = $state(false);
	let zoom = $state(1);
	const compact = $derived(sessionViewState.compact);

	/** The media viewer's Escape: back to 100% first, false when already there. */
	export function resetZoom(): boolean {
		if (zoom === 1) return false;
		zoom = 1;
		return true;
	}

	function postTheme() {
		frame?.contentWindow?.postMessage({ jsonrpc: "2.0", method: PAGE_HOST_CONTEXT_CHANGED_METHOD, params: { theme: themeState.resolved } }, "*");
	}

	$effect(postTheme);
	let failure = $state<string>();
	let attempt = $state(0);
	$effect(() => {
		if (!frame || !resource) return;
		return watchPage(
			frame,
			resource,
			loadTheme,
			() => loaded,
			(reason) => (failure = reason),
		);
	});

	// The card's frame posts the same messages, so only this frame's count here.
	function onmessage(event: MessageEvent) {
		if (frame === null || event.source !== frame.contentWindow) return;
		const message: unknown = event.data;
		if (isSizeChanged(message)) {
			if (!loaded) postTheme();
			height = Math.min(message.params.height, PAGE_FRAME_MAX_HEIGHT_PX);
			loaded = true;
			return;
		}
		// Esc in the page is the viewer's Esc. An image takes the page's place in the viewer, so it
		// hands focus back to the card's button too.
		actOnReaderMessage(frame, message, {
			sessionId,
			onEscape: () => {
				if (!resetZoom()) closeMediaViewer();
			},
			imageOpener: getMediaViewerOpener(),
		});
	}
</script>

<svelte:window {onmessage} />

<!-- Taps on the space between the controls fall through to the dialog, which treats them as backdrop taps. -->
<div data-page-viewer data-page-state={loaded ? "loaded" : "loading"} class={["pointer-events-none flex flex-col *:pointer-events-auto", compact ? "h-full w-full" : "w-[min(90vw,1200px)] gap-[16px]"]}>
	<div class={["relative z-[var(--z-raised)] flex min-w-0 items-center gap-[8px] text-white", compact && "h-[calc(60px+env(safe-area-inset-top))] pt-[env(safe-area-inset-top)] pr-[10px] pl-[16px]"]}>
		<span class="min-w-0 flex-1 truncate text-[14px] font-medium text-white/92">{title}</span>
		{#if !compact}
			<div class="flex h-[36px] items-center rounded-full bg-white/15 font-mono text-[12px]">
				<Button variant="ghost" size="content" tone="inherit" hoverFill="none" iconOnly icon="minus" iconSize={16} class="h-[36px] w-[34px] rounded-full {scrimHover}" disabled={zoom <= PAGE_VIEWER_ZOOM_MIN} ariaLabel="Zoom out" title="Zoom out" onclick={() => (zoom = Math.max(PAGE_VIEWER_ZOOM_MIN, zoom - PAGE_VIEWER_ZOOM_STEP))} />
				<span class="min-w-[44px] text-center tabular-nums" data-page-zoom>{Math.round(zoom * 100)}%</span>
				<Button variant="ghost" size="content" tone="inherit" hoverFill="none" iconOnly icon="plus" iconSize={16} class="h-[36px] w-[34px] rounded-full {scrimHover}" disabled={zoom >= PAGE_VIEWER_ZOOM_MAX} ariaLabel="Zoom in" title="Zoom in" onclick={() => (zoom = Math.min(PAGE_VIEWER_ZOOM_MAX, zoom + PAGE_VIEWER_ZOOM_STEP))} />
			</div>
		{/if}
		{#if !resource}<Button variant="ghost" size="content" tone="inherit" hoverFill="none" iconOnly icon="external-link" iconSize={compact ? 18 : 16} class="rounded-full bg-white/15 {scrimHover} {compact ? 'size-[44px]' : 'size-[36px]'}" ariaLabel="Open in new tab" title="Open in new tab" href="{src}#theme={themeState.resolved}" target="_blank" rel="noopener noreferrer" />{/if}
		<Button variant="ghost" size="content" tone="inherit" hoverFill="none" iconOnly icon="x" iconSize={compact ? 20 : 18} class="rounded-full bg-white/15 {scrimHover} {compact ? 'size-[44px]' : 'size-[36px]'}" ariaLabel="Close media viewer" title="Close" onclick={closeMediaViewer} />
	</div>
	<div class={["overflow-auto bg-bg", compact ? "min-h-0 flex-1 rounded-t-[14px] p-[16px]" : "max-h-[calc(100dvh-136px)] rounded-2xl p-[32px] shadow-popover"]}>
		<!-- The frame lays out at the box's width and scales by the zoom; this box takes the scaled size, so the viewer scrolls it. -->
		<div class="relative mx-auto" style:width="{zoom * 100}%" style:height="{height * zoom}px">
			{#if failure}
				<p role="alert">{failure}</p>
				<Button variant="settings" onclick={() => { failure = undefined; attempt++; }}>Retry</Button>
			{:else}
			{#key attempt}
			<iframe
				bind:this={frame}
				src={resource ? undefined : `${src}#theme=${loadTheme}`}
				{title}
				sandbox="allow-scripts allow-forms"
				referrerpolicy="no-referrer"
				class="absolute top-0 left-0 block origin-top-left border-0"
				style:width="{100 / zoom}%"
				style:height="{height}px"
				style:transform="scale({zoom})"
			></iframe>
			{/key}
			{/if}
		</div>
	</div>
</div>
