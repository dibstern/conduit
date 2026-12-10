<!-- The way back to a live tab from anywhere: every project's tabs, grouped by session, whatever the
     Scope. A sidebar place on desktop (V14), a pinned row above the phone's sessions (V15). -->
<script lang="ts">
	import type { BrowserTabEntry } from "../../../contracts/browser.js";
	import { agentColor, browserTabs, driverStatusLabel } from "../../stores/browser-tabs.svelte.js";
	import { getSessionPhase } from "../../stores/chat.svelte.js";
	import { getSessionDriver } from "../../stores/discovery.svelte.js";
	import { selection } from "../../stores/selection.svelte.js";
	import { openSessionView, sessionViewState } from "../../stores/session-view.svelte.js";
	import { findSession, sessionState } from "../../stores/session.svelte.js";
	import { getProviderPresentation } from "../../utils/provider-presentation.js";
	import { plural } from "../../utils/turns.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";

	const tabs = $derived(browserTabs.tabs);
	const sessions = $derived.by(() => {
		const bySession = new Map<string, BrowserTabEntry[]>();
		for (const tab of tabs) bySession.set(tab.sessionId, [...(bySession.get(tab.sessionId) ?? []), tab]);
		return [...bySession].map(([id, owned]) => ({ id, title: findSession(id)?.title || "Untitled session", count: owned.length }));
	});
	const compact = $derived(sessionViewState.compact);
	// The pinned row speaks for an agent-driven tab first, since that is the one doing something.
	const lead = $derived(tabs.find((tab) => tab.driver === "agent") ?? tabs[0]);
	const leadDriver = $derived(getSessionDriver(lead?.sessionId ?? ""));
	const leadAgent = $derived(getProviderPresentation(leadDriver));
	const leadStatus = $derived(lead && driverStatusLabel(lead.driver === "agent", leadAgent?.label ?? "The agent", getSessionPhase(lead.sessionId) === "processing"));
	let expanded = $state(false);

	/** The session's Browser view, showing the tab picked there last or its first. */
	function openSessionBrowser(sessionId: string) {
		openSessionView(sessionId, "browser");
		selection.open(sessionId);
		expanded = false;
	}

	function choosePinnedRow() {
		const only = sessions.length === 1 ? sessions[0] : undefined;
		if (only) openSessionBrowser(only.id);
		else expanded = !expanded;
	}
</script>

{#snippet sessionRows()}
	{#each sessions as session (session.id)}
		{@const on = !compact && session.id === sessionState.currentId && sessionViewState.rightPaneView === "browser"}
		<Button variant="ghost" size="content" layout="block" tone={on ? "default" : "secondary"} hoverFill={on ? "none" : "sidebar"} data-testid="browser-place-session" data-session-id={session.id} aria-current={on ? "page" : undefined}
			class="mx-[6px] gap-[9px] rounded-[9px] pr-[10px] pl-[34px] text-left font-sans {compact ? 'min-h-[44px] text-[15px]' : 'h-[30px] text-[13px]'} {on ? 'bg-sidebar-active' : ''}"
			onclick={() => openSessionBrowser(session.id)}>
			<span class="min-w-0 flex-1 truncate">{session.title}</span>
			<small class="shrink-0 font-mono text-[11.5px] text-text-dimmer">{session.count}</small>
		</Button>
	{/each}
{/snippet}

{#if lead}
	<nav aria-label="Browser" data-testid="browser-place" class="flex shrink-0 flex-col {compact ? 'pb-[6px]' : 'pb-[6px] pt-[2px]'}">
		{#if compact}
			<Button variant="ghost" size="content" layout="block" tone="default" hoverFill="none" data-testid="browser-pinned-row" aria-expanded={sessions.length > 1 ? expanded : undefined}
				class="mx-[12px] mt-[4px] mb-[2px] gap-[12px] rounded-[14px] bg-bg-alt px-[12px] py-[10px] text-left font-sans" onclick={choosePinnedRow}>
				<span class="grid size-[36px] shrink-0 place-items-center rounded-panel bg-accent/15 text-accent"><Icon name="compass" size={18} /></span>
				<span class="flex min-w-0 flex-1 flex-col leading-[1.3]">
					<b class="text-[15.5px] font-semibold">Browser</b>
					<span class="flex items-center gap-[5px] truncate text-[12.5px] text-text-muted" data-testid="browser-pinned-status">
						{#if lead.driver === "agent"}<span class="flex" style:color={agentColor(leadDriver)}><Icon name={leadAgent?.logo ?? "bot"} size={11} /></span>{/if}
						{leadStatus} · {plural(tabs.length, "tab")}
					</span>
				</span>
				<span class="flex shrink-0 text-text-dimmer"><Icon name={sessions.length === 1 ? "chevron-right" : expanded ? "chevron-up" : "chevron-down"} size={16} /></span>
			</Button>
			{#if expanded && sessions.length > 1}{@render sessionRows()}{/if}
		{:else}
			<div class="mx-[6px] flex h-[34px] items-center gap-[9px] px-[10px] font-sans text-[13.5px] font-medium text-text-secondary">
				<span class="flex text-text-muted"><Icon name="compass" size={15} /></span>
				Browser
				<small class="ml-auto font-mono text-[11.5px] text-text-dimmer" data-testid="browser-place-count">{plural(tabs.length, "tab")}</small>
			</div>
			{@render sessionRows()}
		{/if}
	</nav>
{/if}
