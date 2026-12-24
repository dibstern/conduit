<script lang="ts">
	import { onMount, untrack, type Snippet } from "svelte";
	import type { Machine } from "../../transport/environments.svelte.js";
	import { provideSettings } from "../../stores/settings-target.svelte.js";
	let { machine, children }: { machine: Machine | undefined; children: Snippet } = $props();
	const target = provideSettings(untrack(() => machine));
	onMount(target.observe);
</script>
{@render children()}
