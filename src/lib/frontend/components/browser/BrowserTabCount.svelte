<!-- The open session's tab count, which picks a tab where the strip doesn't fit (V8). -->
<script lang="ts">
	import { selectBrowserTab, selectedBrowserTab, sessionBrowserTabs } from "../../stores/browser-tabs.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import Button from "../ui/Button.svelte";
	import Menu from "../ui/Menu.svelte";
	import MenuRadioGroup from "../ui/MenuRadioGroup.svelte";
	import MenuRadioItem from "../ui/MenuRadioItem.svelte";

	const { class: className = "" }: { class?: string } = $props();
	const sessionId = $derived(sessionState.currentId);
	const tabs = $derived(sessionBrowserTabs(sessionId));
	const selected = $derived(selectedBrowserTab(sessionId));
</script>

{#if sessionId && selected}
	<Menu ariaLabel="Browser tabs" align="end">
		{#snippet trigger({ props })}
			<Button {...props} variant="toolbar" size="content" data-testid="browser-tab-count" class="grid shrink-0 place-items-center text-text-muted {className}" ariaLabel={`${tabs.length} browser tabs`} title="Browser tabs">
				<span aria-hidden="true" class="grid h-[22px] min-w-[22px] place-items-center rounded-md border-[1.5px] border-current px-[5px] text-[11px] leading-none font-bold">{tabs.length}</span>
			</Button>
		{/snippet}
		<MenuRadioGroup value={selected.tabId}>
			{#each tabs as tab (tab.tabId)}
				<MenuRadioItem value={tab.tabId} indicatorPosition="leading" onselect={() => selectBrowserTab(sessionId, tab.tabId)}><span class="max-w-[240px] truncate">{tab.title || tab.url}</span></MenuRadioItem>
			{/each}
		</MenuRadioGroup>
	</Menu>
{/if}
