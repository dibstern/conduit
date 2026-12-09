<!--
  A subagent's prompt in its open Tasks row. Folded to two lines until tapped;
  expanded, it splits into paragraphs and scrolls past eight lines. Tapping
  never navigates. Whether it is expanded is its own business.
-->
<script lang="ts">
	import { tick } from "svelte";
	import { copyToClipboard } from "../../utils/clipboard.js";
	import { scrollFade } from "../../utils/scroll-fade.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";

	let { prompt, hue }: { prompt: string; hue: string } = $props();

	let expanded = $state(false);
	let copied = $state(false);
	let fold = $state<HTMLButtonElement | HTMLAnchorElement>();
	let less = $state<HTMLButtonElement | HTMLAnchorElement>();
	const paragraphs = $derived(prompt.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean));

	/** The control pressed goes away, so focus moves to the one that undoes it. */
	async function expand(open: boolean) {
		expanded = open;
		await tick();
		(open ? less : fold)?.focus();
	}

	async function copy() {
		if (!(await copyToClipboard(prompt))) return;
		copied = true;
		setTimeout(() => (copied = false), 2000);
	}
</script>

<div data-testid="task-prompt" data-expanded={expanded} style:--hue={hue}>
	<div class="mt-[8px] mb-[3px] flex min-h-[22px] items-center gap-[8px] font-mono text-[10.5px] text-text-dimmer">
		Prompt
		{#if expanded}
			<span class="ml-auto inline-flex gap-[6px]">
				<Button variant="chip" size="content" tone="default" icon={copied ? "check" : "copy"} iconSize={11} class="h-[22px] gap-[5px] rounded-full px-[8px] font-sans text-[11.5px] font-medium" data-testid="task-prompt-copy" onclick={copy}>{copied ? "Copied" : "Copy"}</Button>
				<Button bind:element={less} variant="chip" size="content" tone="default" class="h-[22px] gap-[5px] rounded-full px-[8px] font-sans text-[11.5px] font-medium" data-testid="task-prompt-less" aria-expanded={true} onclick={() => expand(false)}>Show less<Icon name="chevron-up" size={11} /></Button>
			</span>
		{/if}
	</div>
	{#if expanded}
		<div class="rounded-r-[6px] border-l-2 border-(--hue) py-[2px] pl-[9px] text-[12.5px] leading-[1.45] text-text-muted">
			<!-- Focusable so the keyboard can scroll it. Home and End scroll here rather than reach the turn's step keys. -->
			<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
			<div data-testid="task-prompt-text" role="region" aria-label="Prompt" tabindex="0" class="max-h-[calc(8*1.45em_+_12px)] overflow-y-auto overscroll-contain pr-[10px] select-text" onkeydown={(event) => { if (event.key === "Home" || event.key === "End") event.stopPropagation(); }} {@attach scrollFade}>
				{#each paragraphs as paragraph, index (index)}<p class="mb-[6px] whitespace-pre-wrap last:mb-0">{paragraph}</p>{/each}
			</div>
		</div>
	{:else}
		<Button bind:element={fold} variant="ghost" size="content" layout="flow" tone="inherit" hoverFill="text" class="block w-full rounded-r-[6px] border-l-2 border-border py-[2px] pl-[9px] text-left text-[12.5px] leading-[1.45] text-text-muted hover:border-(--hue)" data-testid="task-prompt-fold" aria-expanded={false} onclick={() => expand(true)}>
			<span class="line-clamp-2">{prompt}</span>
		</Button>
	{/if}
</div>
