<!-- Who drives a Browser Tab, and the switch to the other side (V3, V8). Its parent sets `--agent`. -->
<script lang="ts">
	import type { BrowserDriver, BrowserTabId } from "../../../contracts/browser.js";
	import { driverStatusLabel } from "../../stores/browser-tabs.svelte.js";
	import { isProcessing } from "../../stores/chat.svelte.js";
	import { getSessionDriver } from "../../stores/discovery.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { toastFailure } from "../../transport/rpc-errors.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import { getProviderPresentation } from "../../utils/provider-presentation.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";

	const { tabId, driver, compact = false }: { tabId: BrowserTabId; driver: { driver: BrowserDriver; epoch: number }; compact?: boolean } = $props();

	const agent = $derived(getProviderPresentation(getSessionDriver(sessionState.currentId ?? "")));
	const agentDrives = $derived(driver.driver === "agent");
	const status = $derived(driverStatusLabel(agentDrives, agent?.label ?? "The agent", isProcessing()));
	const action = $derived(agentDrives ? "Take control" : `Hand back to ${agent?.label ?? "the agent"}`);
	const icon = $derived(agentDrives ? (agent?.logo ?? "bot") : "hand");
	const iconTone = $derived(agentDrives ? "text-(--agent)" : "text-accent");
	const actionTone = $derived(agentDrives ? "text-accent" : "text-[color-mix(in_srgb,var(--agent)_80%,var(--color-text))]");

	function switchDriver() {
		void rpc("SetBrowserDriver", { tabId, driver: agentDrives ? "user" : "agent", epoch: driver.epoch }).catch(toastFailure("Could not switch who drives the tab"));
	}
</script>

<Button variant="toolbar" size="content" tone="inherit" hoverFill="none" data-testid="browser-driver-toggle" data-driver={driver.driver} class="shrink-0 whitespace-nowrap inset-ring {compact ? 'h-[44px] gap-[8px] rounded-[12px] pr-[12px] pl-[10px] text-left' : 'mx-[3px] h-[26px] gap-[5px] rounded-lg pr-[9px] pl-[7px] text-xs font-medium text-text-secondary'} {agentDrives ? 'bg-(--agent)/10 inset-ring-(--agent)/40' : 'bg-accent/10 inset-ring-accent/45'}" onclick={switchDriver}>
	{#if compact}
		<span class="flex {iconTone}"><Icon name={icon} size={18} /></span>
		<span class="flex flex-col leading-[1.2]"><span class="text-[11px] text-text-muted">{status}</span> <b class="text-[13.5px] font-semibold {actionTone}">{action}</b></span>
	{:else}
		<span class="flex {iconTone}"><Icon name={icon} size={12} /></span>
		<span class="flex gap-[5px] @max-[520px]:sr-only">{status} <span class="text-text-dimmer">·</span></span> <b class="font-semibold {actionTone}">{action}</b>
	{/if}
</Button>
