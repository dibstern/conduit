<script lang="ts">
	import { Schema } from "effect";
	import { BUILD_ID } from "../../../build-id.js";
	import { PageSizeChangedSchema } from "../../../contracts/page.js";
	import {
		PAGE_CARD_DEFAULT_HEIGHT_PX,
		PAGE_INLINE_MAX_HEIGHT_PX,
	} from "../../../contracts/page-constants.js";
	import type { PublishedPage } from "../../stores/chat.svelte.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";

	let { page, project }: { page: PublishedPage; project: string } = $props();

	const isSizeChanged = Schema.is(PageSizeChangedSchema);
	const src = $derived(`/p/${encodeURIComponent(project)}/pages/${page.page.attachmentHash}/${BUILD_ID}`);

	let frame = $state<HTMLIFrameElement | null>(null);
	let attempt = $state(0);
	let height = $state(PAGE_CARD_DEFAULT_HEIGHT_PX);
	let loaded = $state(false);
	/** Why the route refused the page; the frame itself cannot tell us. */
	let failure = $state<string>();
	const phase = $derived(!page.stored ? "removed" : failure !== undefined ? "failed" : loaded ? "loaded" : "loading");

	// Only this card's own frame may resize it: any other window can post the same message.
	function onmessage(event: MessageEvent) {
		if (frame === null || event.source !== frame.contentWindow || !isSizeChanged(event.data)) return;
		height = Math.min(event.data.params.height, PAGE_INLINE_MAX_HEIGHT_PX);
		loaded = true;
	}

	// A frame loads an error response like any page. A page that loaded has
	// already reported its size; otherwise ask the route what it answered.
	// A size report that lands while we ask settles it: the page loaded.
	async function onload() {
		if (loaded) return;
		try {
			const response = await fetch(src);
			void response.body?.cancel();
			if (response.ok) loaded = true;
			else if (!loaded) failure = `Conduit answered ${response.status} for it.`;
		} catch {
			if (!loaded) failure = "Conduit didn’t answer.";
		}
	}

	function retry() {
		failure = undefined;
		loaded = false;
		height = PAGE_CARD_DEFAULT_HEIGHT_PX;
		attempt++;
	}
</script>

<svelte:window {onmessage} />

<!-- A page html_render published. The frame never gets allow-same-origin, so
     the page cannot reach conduit; only its size comes back. -->
<div class="page-card min-w-0" data-page-card={page.pageId} data-page-state={phase} aria-busy={phase === "loading"}>
	<div class="mb-[14px] flex h-[32px] min-w-0 items-center gap-[8px] border-b border-border-subtle text-text-secondary">
		<span class="shrink-0" aria-hidden="true"><Icon name={phase === "loading" ? "loader-circle" : "app-window"} size={14} class={phase === "loading" ? "motion-safe:animate-spin" : ""} /></span>
		<span class="min-w-0 flex-1 truncate text-base font-medium">{page.title}</span>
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
		<div class="relative">
			{#key attempt}
				<iframe
					bind:this={frame}
					{src}
					title={page.title}
					sandbox="allow-scripts allow-forms"
					loading="lazy"
					class="block w-full border-0 {phase === 'loading' ? 'invisible' : ''}"
					style:height="{height}px"
					{onload}
				></iframe>
			{/key}
			{#if phase === "loading"}
				<div class="absolute inset-0 rounded-lg bg-bg-alt motion-safe:animate-pulse" aria-hidden="true"></div>
			{/if}
		</div>
	{/if}
</div>
