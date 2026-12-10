<!-- Asks where a dev server or page opens: a tab in conduit's browser or a new browser tab.
     A menu at the anchor on desktop (V16, V18); on the phone an action sheet that can also copy the link (V17, V19). -->
<script lang="ts">
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { showToast } from "../../stores/ui.svelte.js";
	import { copyToClipboard } from "../../utils/clipboard.js";
	import Menu from "../ui/Menu.svelte";
	import MenuItem from "../ui/MenuItem.svelte";

	let { anchor, title, detail, href, onconduit, onclose }: {
		anchor: HTMLElement;
		/** The sheet's heading and the address beside it. */
		title: string;
		detail: string;
		/** Where a new tab goes; without one, New tab and Copy link are disabled. */
		href: string | undefined;
		onconduit: () => void;
		onclose: () => void;
	} = $props();

	let open = $state(true);
	const sheet = $derived(sessionViewState.compact);

	async function copyLink(link: string) {
		if (await copyToClipboard(link)) showToast("Link copied");
		else showToast("Failed to copy", { variant: "error" });
	}
</script>

<Menu
	bind:open
	presentation={sheet ? "sheet" : "popover"}
	appearance="final"
	customAnchor={anchor}
	side="bottom"
	align="end"
	ariaLabel={`Open ${title}`}
	class="min-w-[220px]"
	data-testid="open-where"
	onopenchange={(next) => { if (!next) onclose(); }}
	onCloseAutoFocus={(event) => { event.preventDefault(); anchor.focus(); }}
	sheetBottomPadding={22}
>
	{#snippet trigger()}{/snippet}
	{#if sheet}
		<div class="flex items-baseline gap-[10px] px-[18px] pt-[3px] pb-[6px]">
			<span class="min-w-0 flex-1 truncate text-[17px] font-semibold tracking-[-0.01em] text-text">{title}</span>
			<span class="max-w-1/2 shrink-0 truncate font-mono text-[11.5px] text-text-dimmer">{detail}</span>
		</div>
	{/if}
	<MenuItem icon="compass" onselect={onconduit}>Open in conduit browser</MenuItem>
	<MenuItem icon="external-link" {href} target="_blank" rel="noopener noreferrer" disabled={href === undefined}>Open in new tab</MenuItem>
	{#if sheet}
		<MenuItem icon="copy" disabled={href === undefined} onselect={() => href && copyLink(href)}>Copy link</MenuItem>
	{/if}
</Menu>
