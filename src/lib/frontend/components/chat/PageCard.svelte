<script lang="ts">
	import { Schema } from "effect";
	import { tick } from "svelte";
	import { remoteResource, watchPage } from "../../transport/environment-resources.js";
	import { BUILD_ID } from "../../../build-id.js";
	import {
		PAGE_HOST_CONTEXT_CHANGED_METHOD,
		PageFocusChangedSchema,
		PageSizeChangedSchema,
	} from "../../../contracts/page.js";
	import {
		PAGE_CARD_DEFAULT_HEIGHT_PX,
		PAGE_FRAME_MAX_HEIGHT_PX,
		PAGE_INLINE_FADE_HEIGHT_PX,
		PAGE_INLINE_MAX_HEIGHT_PX,
	} from "../../../contracts/page-constants.js";
	import type { PublishedPage } from "../../stores/chat.svelte.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { themeState } from "../../stores/theme.svelte.js";
	import { openMediaViewer } from "../../stores/ui.svelte.js";
	import { actOnReaderMessage } from "../../utils/page-frame.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";

	let { page, project, sessionId }: { page: PublishedPage; project: string; sessionId: string | undefined } = $props();

	const isSizeChanged = Schema.is(PageSizeChangedSchema);
	const isFocusChanged = Schema.is(PageFocusChangedSchema);
	const resource = $derived(remoteResource(project, page.page.attachmentHash));
	const src = $derived(
		resource ? "" : `/p/${encodeURIComponent(project)}/pages/${page.page.attachmentHash}/${BUILD_ID}`,
	);

	let frame = $state<HTMLIFrameElement | null>(null);
	let card: HTMLElement;
	let strip: HTMLElement;
	let attempt = $state(0);
	/** The theme in the frame's URL, set per load: changing the URL would navigate the frame. */
	let loadTheme = $state(themeState.resolved);
	let cardWidth = $state(0);
	/** The height the page last reported. */
	let reported = $state<number>();
	/** Until the page reports, its height measured at publish at the widest width the card fits, else the narrowest. */
	const measured = $derived.by(() => {
		let row = page.heights[0];
		for (const next of page.heights) if (next.width <= cardWidth) row = next;
		return row?.[themeState.resolved] ?? PAGE_CARD_DEFAULT_HEIGHT_PX;
	});
	/** The page's own height. The frame always matches it, so the page never scrolls inside. */
	const height = $derived(Math.min(reported ?? measured, PAGE_FRAME_MAX_HEIGHT_PX));
	let expanded = $state(false);
	let loaded = $state(false);
	/** Focus is in the frame, so the card shows conduit's focus ring. CSS cannot see focus inside a frame. */
	let framed = $state(false);
	/** Why the route refused the page; the frame itself cannot tell us. */
	let failure = $state<string>();
	const phase = $derived(!page.stored ? "removed" : failure !== undefined ? "failed" : loaded ? "loaded" : "loading");
	const clipped = $derived(height > PAGE_INLINE_MAX_HEIGHT_PX);
	const actionIconSize = $derived(sessionViewState.compact ? 15 : 14);
	const actionClass = $derived(sessionViewState.compact ? "size-[32px] rounded-lg" : "size-[28px] rounded-lg");

	function postTheme() {
		frame?.contentWindow?.postMessage({ jsonrpc: "2.0", method: PAGE_HOST_CONTEXT_CHANGED_METHOD, params: { theme: themeState.resolved } }, "*");
	}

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

	// Runs again whenever the theme changes or Retry makes a new frame.
	$effect(postTheme);

	// Only this card's own frame may resize it, or act for the reader: any other window can post the same message.
	function onmessage(event: MessageEvent) {
		if (frame === null || event.source !== frame.contentWindow) return;
		const message: unknown = event.data;
		if (isSizeChanged(message)) {
			// The page listens from its first report on; a theme change before that went nowhere.
			if (!loaded) postTheme();
			reported = message.params.height;
			loaded = true;
			return;
		}
		if (isFocusChanged(message)) {
			framed = message.params.focused && document.activeElement === frame;
			return;
		}
		// Esc is a key, so the card shows its ring even when conduit's last input was a click.
		// focusVisible is missing from TypeScript's DOM types.
		actOnReaderMessage(frame, message, { sessionId, onEscape: () => card.focus({ preventScroll: true, focusVisible: true } as FocusOptions), imageOpener: frame });
	}

	// A frame loads an error response like any page. A page that loaded has
	// already reported its size; otherwise ask the route what it answered.
	// A size report that lands while we ask settles it: the page loaded.
	async function onload() {
		if (loaded || resource) return;
		const target = frame;
		try {
			const response = await fetch(src);
			void response.body?.cancel();
			if (target !== frame) return;
			if (response.ok) loaded = true;
			else if (!loaded) failure = `Conduit answered ${response.status} for it.`;
		} catch {
			if (target === frame && !loaded) failure = "Conduit didn’t answer.";
		}
	}

	function retry() {
		failure = undefined;
		loaded = false;
		reported = undefined;
		loadTheme = themeState.resolved;
		attempt++;
	}

	// The reader is down at the chip; Show less keeps the card's top in view.
	async function toggle() {
		expanded = !expanded;
		if (expanded) return;
		await tick();
		strip.scrollIntoView({ block: "nearest" });
	}
</script>

<svelte:window {onmessage} />

<!-- A page html_render published. The frame never gets allow-same-origin, so
     the page cannot reach conduit: it reports its size, and passes on the
     reader's link and image clicks and conduit's keys. While focus is in the
     frame the card shows conduit's focus ring. A page taller than the inline
     cap clips with a fade until the reader expands it. -->
<div bind:this={card} bind:clientWidth={cardWidth} tabindex="-1" class="page-card min-w-0 rounded-md outline-offset-4 {framed ? 'outline-2 outline-text' : ''}" data-page-card={page.pageId} data-page-state={phase} aria-busy={phase === "loading"}>
	<div bind:this={strip} class="mb-[14px] flex h-[32px] min-w-0 items-center gap-[8px] border-b border-border-subtle text-text-secondary">
		<span class="shrink-0" aria-hidden="true"><Icon name={phase === "loading" ? "loader-circle" : "app-window"} size={14} class={phase === "loading" ? "motion-safe:animate-spin" : ""} /></span>
		<span class="min-w-0 flex-1 truncate text-base font-medium">{page.title}</span>
		{#if phase !== "removed"}
			<span class={["-mr-[6px] flex shrink-0 gap-[2px]", phase === "loading" && "opacity-45"]}>
				<Button variant="ghost" size="content" tone="muted" iconOnly icon="maximize-2" iconSize={actionIconSize} touchTarget class={actionClass} ariaLabel="Full screen" title="Full screen" onclick={(event) => openMediaViewer({ kind: "page", src, resource, title: page.title, sessionId }, event.currentTarget)} />
				{#if !resource}<Button variant="ghost" size="content" tone="muted" iconOnly icon="external-link" iconSize={actionIconSize} touchTarget class={actionClass} ariaLabel="Open in new tab" title="Open in new tab" href="{src}#theme={themeState.resolved}" target="_blank" rel="noopener noreferrer" />{/if}
			</span>
		{/if}
	</div>
	{#if phase === "removed"}
		<div class="flex items-center gap-[12px] rounded-lg border border-dashed border-border px-[16px] py-[14px] text-base leading-[1.45] text-text-muted">
			<span class="shrink-0 text-text-dimmer" aria-hidden="true"><Icon name="file-x" size={16} /></span>
			<div class="min-w-0 flex-1"><b class="block text-lg font-semibold text-text">This page is no longer stored</b>Conduit’s retention rules removed it with this session’s older files.</div>
		</div>
	{:else if phase === "failed"}
		<div class="flex items-center gap-[12px] rounded-lg border border-[color-mix(in_srgb,var(--color-error)_30%,var(--color-border))] bg-error-bg px-[16px] py-[14px] text-base leading-[1.45] text-text-muted">
			<span class="shrink-0 text-error" aria-hidden="true"><Icon name="circle-alert" size={16} /></span>
			<div class="min-w-0 flex-1"><b class="block text-lg font-semibold text-error">Couldn’t load this page</b>{failure} <span class="font-mono text-mono-xs text-text-dimmer">pg_{page.pageId.slice(0, 6)}</span></div>
			<Button variant="chip" size="phone-card-action" class="shrink-0 font-medium" icon="refresh-cw" iconSize={13} onclick={retry}>Retry</Button>
		</div>
	{:else}
		<div class="relative overflow-clip" style:max-height={expanded ? undefined : `${PAGE_INLINE_MAX_HEIGHT_PX}px`}>
			{#key attempt}
				<iframe
					bind:this={frame}
					src={resource ? undefined : `${src}#theme=${loadTheme}`}
					title={page.title}
					sandbox="allow-scripts allow-forms"
					referrerpolicy="no-referrer"
					loading="lazy"
					class="block w-full border-0 {phase === 'loading' ? 'invisible' : ''}"
					style:height="{height}px"
					{onload}
				></iframe>
			{/key}
			{#if phase === "loading"}
				<div class="absolute inset-0 rounded-lg bg-bg-alt motion-safe:animate-pulse" aria-hidden="true"></div>
			{:else if clipped && !expanded}
				<div data-page-fade class="pointer-events-none absolute inset-x-0 bottom-0 bg-[linear-gradient(transparent,var(--color-bg))]" style:height="{PAGE_INLINE_FADE_HEIGHT_PX}px" aria-hidden="true"></div>
			{/if}
		</div>
		{#if clipped}
			<div class="mt-[8px] flex justify-center">
				<Button variant="chip" size="phone-card-action" class="font-medium" icon={expanded ? "chevron-up" : "chevron-down"} iconSize={13} aria-expanded={expanded} onclick={toggle}>{expanded ? "Show less" : "Show full page"}</Button>
			</div>
		{/if}
	{/if}
</div>
