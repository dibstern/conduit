<script lang="ts">
	import type { Snippet } from "svelte";
	import { on } from "svelte/events";
	import { anchorTop, type ScrollController } from "../../stores/scroll-controller.svelte.js";
	import type { PendingReveal } from "../../stores/turn-panel.svelte.js";
	import { plural, type TurnLogEntry, type TurnPhase } from "../../utils/turns.js";
	import Button from "../ui/Button.svelte";

	let { class: className, mode, phase, pending, stepCount, entries, row, onreposition }: {
		class: string;
		mode: "collapsed" | "hidden" | "shown";
		phase: TurnPhase;
		pending: PendingReveal | null;
		stepCount: number;
		entries: readonly TurnLogEntry[];
		row: Snippet<[TurnLogEntry]>;
		onreposition: ScrollController["reposition"];
	} = $props();
	// A Turn keeps its reader's choice through collapse and phase changes.
	let choice = $state<"ticker" | "all" | null>(null);
	const rowMode = $derived(phase === "settled" ? "all" : choice ?? "ticker");
	const steps = $derived(entries.filter((entry) => entry.kind === "visit" || (entry.kind === "step" && entry.part.type !== "system")));
	const earlierCount = $derived(Math.max(0, steps.length - 3));
	// A visit row is as recent as its latest step, so the ticker keeps the three latest rows.
	const recency = (entry: TurnLogEntry) => entry.kind === "visit" ? entry.steps.at(-1)?.index ?? entry.index : entry.index;
	const earlierIndex = $derived(steps.map(recency).sort((a, b) => b - a)[2] ?? 0);
	let logEl: HTMLDivElement | undefined = $state();
	$effect(() => { if (pending?.target.kind === "step") choice = "all"; });
	// Keep shown rows mounted when the log is hidden or the turn collapses, so row details survive.
	let logMounted = $state(false);
	$effect(() => { if (mode === "shown" && rowMode === "all") logMounted = true; });
	const visibleEntries = $derived(logMounted || rowMode === "all" ? entries : entries.filter((entry) => recency(entry) >= earlierIndex));
	async function toggleEarlier() {
		const row = rowMode === "ticker"
			? [...(logEl?.querySelectorAll("[data-log-part]") ?? [])].at(-1)
			: logEl?.querySelector("button");
		const before = row?.getBoundingClientRect().top;
		await onreposition({
			change: () => { choice = rowMode === "ticker" ? "all" : "ticker"; },
			top: () => row && before !== undefined && mode === "shown" && !pending ? anchorTop(row, before) : null,
		});
	}

	// Safari only paints :active when a touch listener covers the target.
	function enableTouchActive(node: HTMLDivElement) {
		return { destroy: on(node, "touchstart", () => {}, { passive: true }) };
	}
</script>

{#if logMounted || mode === "shown"}
	<div bind:this={logEl} class={className} use:enableTouchActive role="region" aria-label={`Turn log, ${stepCount} ${stepCount === 1 ? "step" : "steps"}`} hidden={mode !== "shown"} data-testid={phase !== "settled" ? "turn-live-activity" : undefined}>
		{#if phase !== "settled" && earlierCount > 0}
			<Button variant="ghost" size="content" tone="secondary" hoverFill="none" align="start" touchTarget
				class="gap-[8px] px-[6px] pl-0 py-[7px] text-[12px]" ariaLabel={rowMode === "ticker" ? `+ ${plural(earlierCount, "earlier step")}` : "Hide earlier steps"} aria-expanded={rowMode === "all"} onclick={toggleEarlier}>
				<!-- The 14px slot centres "+" on the step icons below. -->
				<span class="w-[14px] shrink-0 text-center" aria-hidden="true">{rowMode === "ticker" ? "+" : ""}</span>{rowMode === "ticker" ? plural(earlierCount, "earlier step") : "Hide earlier steps"}</Button>
		{/if}
		{#each visibleEntries as entry (entry.uuid)}
			<div hidden={rowMode === "ticker" && recency(entry) < earlierIndex}>{@render row(entry)}</div>
		{/each}
	</div>
{/if}

<style>
	[role="region"] :global(::selection) { background:var(--color-accent-bg); color:inherit; }
</style>
