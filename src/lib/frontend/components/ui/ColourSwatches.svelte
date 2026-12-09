<script lang="ts">
	let { value, onchange, colours, label, disabled = false, dense = false, tabindex }: {
		value: string;
		onchange: (colour: string) => void;
		/** `paint` is any CSS background, so a swatch can be a gradient. */
		colours: readonly { value: string; paint: string; label: string }[];
		label: string;
		disabled?: boolean;
		/** 30px targets 2px apart, so nine swatches fit one narrow row on a pointer screen. */
		dense?: boolean;
		/** -1 for a pointer-only copy whose keyboard route is elsewhere. */
		tabindex?: number | undefined;
	} = $props();
</script>

<div class="flex flex-wrap {dense ? 'gap-[2px]' : 'gap-[6px]'}" role="group" aria-label={label}>
	{#each colours as colour (colour.value)}
		<button type="button" {disabled} {tabindex} aria-label={colour.label} aria-pressed={value.toLowerCase() === colour.value}
			onclick={() => onchange(colour.value)}
			class="flex {dense ? 'size-[30px]' : 'size-[38px]'} max-md:size-[44px] items-center justify-center rounded-full cursor-pointer focus-visible:outline-2 focus-visible:outline-text disabled:opacity-50">
			<span class="size-[22px] rounded-full ring-offset-2 ring-offset-settings-card {value.toLowerCase() === colour.value ? 'ring-2 ring-text' : ''}" style:background={colour.paint}></span>
		</button>
	{/each}
</div>
