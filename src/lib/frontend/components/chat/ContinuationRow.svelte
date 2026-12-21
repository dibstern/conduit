<!-- The work after an Answer message, inside the same Turn. Its head wears the
     Turn strip's head style but reads only its own time and counts: the strip
     above keeps the Turn's label, bill, tabs and recap. The chevron folds its log. -->
<script lang="ts">
	import type { Snippet } from "svelte";
	import { fmtDuration } from "../../utils/turns.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";

	let { key, duration, counts, open, ontoggle, children }: {
		key: string;
		duration: number | undefined;
		counts: string;
		open: boolean;
		ontoggle: () => void;
		children: Snippet;
	} = $props();
</script>

<div class="max-w-[820px] mx-auto px-[14px] md:px-[32px] mb-[14px]" data-testid="turn-continuation" data-continuation={key}>
	<div class="md:ml-[42px] overflow-hidden rounded-[14px] border border-border bg-turn-bg">
		<div class="px-[12px] py-[8px]">
			<Button variant="ghost" size="content" tone="inherit" hoverFill="none" align="start" touchTarget
				class="rounded-[4px] focus-visible:ring-offset-2 focus-visible:ring-offset-turn-bg gap-[6px] text-[13px] min-w-0" data-testid="turn-continuation-toggle" aria-expanded={open} onclick={ontoggle}>
				<Icon name={open ? "chevron-down" : "chevron-right"} size={14} class="shrink-0 text-text-dimmer" />
				<span class="text-[14px] font-semibold text-text">{duration === undefined ? "Continued" : "Continued for"}</span>
				{#if duration !== undefined}<span class="font-mono text-[12px] text-text-dimmer shrink-0">{fmtDuration(duration)}</span>{/if}
				{#if counts}<span class="truncate text-[12px] text-text-muted">· {counts}</span>{/if}
			</Button>
		</div>
		{#if open}{@render children()}{/if}
	</div>
</div>
