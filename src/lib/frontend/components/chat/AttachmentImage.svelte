<script lang="ts">
	import type { Snippet } from "svelte";
	import { watchImage, type MediaResource } from "../../transport/environment-resources.js";
	let {
		src,
		resource,
		children,
	}: { src: string; resource?: MediaResource | undefined; children: Snippet<[string]> } = $props();
	let image = $state.raw<{ resource: MediaResource; url?: string }>();
	$effect(() => {
		if (!resource) return;
		const current = resource;
		return watchImage(
			current,
			(url) => (image = { resource: current, url }),
			() => (image = { resource: current }),
		);
	});
</script>
{#if !resource}
	{@render children(src)}
{:else if image?.resource === resource}
	{#if image.url}
		{@render children(image.url)}
	{:else}
		<span role="status">Image unavailable</span>
	{/if}
{/if}
