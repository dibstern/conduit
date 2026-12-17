<!-- A full-pane page in place of the tab's frame, saying why there is no page and offering one action (V22, V23). -->
<script lang="ts" module>
	export type BrowserState = {
		state: "empty" | "refused" | "crashed" | "reconnecting" | "stale";
		icon: string;
		tone?: "neutral" | "error" | "warning";
		title: string;
		detail: string;
		code?: string;
		action: { icon: string; label: string; run: () => void };
		/** Lets the last frame show through, dimmed, as the page it stands in for. */
		overlay?: boolean;
	};
</script>

<script lang="ts">
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";

	const { state, icon, tone = "neutral", title, detail, code, action, overlay = false }: BrowserState = $props();

	const TONES = { neutral: "bg-chip text-text-muted", error: "bg-error-bg text-error", warning: "bg-warning-bg text-warning" };
</script>

<div data-testid="browser-state" data-state={state} role="status" class="absolute inset-0 flex flex-col items-center justify-center gap-1.5 p-6 text-center {overlay ? 'bg-bg-surface/72' : 'bg-bg-surface'}">
	<span class="grid size-11 place-items-center rounded-xl {TONES[tone]}"><Icon name={icon} size={22} /></span>
	<h3 class="m-0 mt-1.5 text-[17px] font-semibold text-text">{title}</h3>
	<p class="m-0 max-w-[340px] text-[13px] leading-normal text-text-muted">{detail}</p>
	{#if code}<p class="m-0 font-mono text-[10px] tracking-[.04em] text-text-dimmer uppercase">{code}</p>{/if}
	<Button variant="chip" size="content" icon={action.icon} iconSize={13} class="mt-2.5 h-7 gap-1.5 rounded-full px-3 text-[13px] font-medium" onclick={action.run}>{action.label}</Button>
</div>
