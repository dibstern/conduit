<!-- The page's select menu, drawn over the page under its field while you drive (V24). Its parent is the scaled page frame. -->
<script lang="ts">
	import type { SelectMenu } from "../../../contracts/browser.js";
	import Button from "../ui/Button.svelte";

	const { menu, scale, onchoose, oncancel }: { menu: SelectMenu; scale: number; onchoose: (values: readonly string[]) => void; oncancel: () => void } = $props();

	const stop = (event: Event) => event.stopPropagation();
	const rows = (list: HTMLElement) => [...list.querySelectorAll<HTMLButtonElement>("[role=option]:enabled")];

	// Keys go to the menu while it is open, starting on the chosen option, as in a native menu.
	function focusChosen(list: HTMLElement) {
		const enabled = rows(list);
		(enabled.find((row) => row.ariaSelected === "true") ?? enabled[0])?.focus();
	}

	// Arrows, Home and End move between options and Enter or Space picks one; Escape and Tab close the menu unchanged.
	function keyDown(event: KeyboardEvent & { currentTarget: HTMLElement }) {
		event.stopPropagation();
		const enabled = rows(event.currentTarget);
		const at = enabled.findIndex((row) => row === document.activeElement);
		const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: enabled.length - 1 }[event.key];
		if (to !== undefined) enabled[Math.min(Math.max(to, 0), enabled.length - 1)]?.focus();
		else if (event.key === "Escape" || event.key === "Tab") oncancel();
		else return;
		event.preventDefault();
	}
</script>

<!-- Presses here pick an option rather than reaching the page under the menu. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div data-testid="browser-select-menu" role="listbox" tabindex="-1" class="absolute z-[var(--z-popover)] flex max-h-[min(360px,60vh)] flex-col overflow-y-auto rounded-[12px] bg-[color-mix(in_srgb,var(--color-popover-bg)_86%,transparent)] p-[5px] shadow-[0_0_0_1px_var(--color-border-chip),0_14px_36px_rgb(0_0_0/0.16)] backdrop-blur-[12px]" style:left={`${menu.anchor.x * scale}px`} style:top={`${(menu.anchor.y + menu.anchor.height) * scale + 6}px`} style:width={`${menu.anchor.width * scale}px`} onpointerdown={stop} onmousedown={stop} onmousemove={stop} onmouseup={stop} onwheel={stop} oncontextmenu={stop} onkeydown={keyDown} onkeyup={stop} {@attach focusChosen}>
	{#each menu.options as option, index (index)}
		<Button variant="picker-row" size="content" layout="block" align="start" role="option" data-testid="browser-select-option" aria-selected={option.selected} disabled={option.disabled} class="min-h-[44px] max-md:min-h-[44px] shrink-0 gap-[12px] rounded-[12px] px-[12px] text-[15px] {option.selected ? 'bg-accent/14' : ''}" onclick={() => onchoose([option.value])}>
			<span aria-hidden="true" class="size-[20px] shrink-0 rounded-full border-solid {option.selected ? 'border-[6px] border-accent' : 'border-2 border-border'}"></span>
			<span class="min-w-0 truncate">{option.label}</span>
		</Button>
	{/each}
</div>
