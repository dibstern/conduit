<script lang="ts">
	import type { EnvironmentSearch } from "../../stores/environment-search.svelte.js";
	import Button from "../ui/Button.svelte";
	let { search }: { search: EnvironmentSearch } = $props();
</script>
{#each search.failures as source (source)}
		<div role="alert" class="flex items-center justify-between gap-2 p-2 text-xs text-error">
			<span>{source.label} · {source.failure}</span>
			<Button variant="settings" disabled={source.loading || !source.available} onclick={()=>source.fetch()}>Retry</Button>
		</div>
{/each}
