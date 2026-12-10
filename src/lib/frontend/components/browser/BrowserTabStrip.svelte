<!-- The open session's Browser Tabs, once it has more than one (V1). The pick is this device's alone.
     A header too narrow for the strip shows the tab count instead. -->
<script lang="ts">
	import { agentColor, selectBrowserTab, selectedBrowserTab, sessionBrowserTabs } from "../../stores/browser-tabs.svelte.js";
	import { getSessionDriver } from "../../stores/discovery.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import Icon from "../ui/Icon.svelte";
	import Tabs from "../ui/Tabs.svelte";
	import BrowserTabCount from "./BrowserTabCount.svelte";

	const sessionId = $derived(sessionState.currentId);
	const tabs = $derived(sessionBrowserTabs(sessionId));
	const selected = $derived(selectedBrowserTab(sessionId));
	const agentDrives = $derived(new Set(tabs.filter((tab) => tab.driver === "agent").map((tab) => tab.tabId)));
	const dot = $derived(agentColor(getSessionDriver(sessionId ?? "")));
</script>

{#if sessionId && selected && tabs.length > 1}
	<!-- The list's own display rule outranks a utility, so a wrapper hides it. -->
	<div class="contents @max-[360px]:hidden">
		<Tabs value={selected.tabId} options={tabs.map((tab) => ({ value: tab.tabId, label: tab.title || tab.url, testId: "browser-tab" }))} label="Browser tabs" variant="pill" class="min-w-0 overflow-hidden" onValueChange={(tabId) => selectBrowserTab(sessionId, tabId)}>
			{#snippet optionContent(option)}
				<span class="flex min-w-0 items-center gap-[5px]">
					<Icon name="globe" size={12} />
					<span class="max-w-[120px] truncate">{option.label}</span>
					{#if agentDrives.has(option.value)}<i aria-hidden="true" class="size-1.5 shrink-0 rounded-full" style:background={dot}></i>{/if}
				</span>
			{/snippet}
		</Tabs>
	</div>
	<BrowserTabCount class="size-7 rounded-md @min-[360px]:hidden" />
{/if}
