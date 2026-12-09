<script lang="ts">
	import type { Snippet } from "svelte";
	import type { TurnPanelState } from "../../stores/turn-panel.svelte.js";
	import { assertNever } from "../../../utils.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { STOPS, type ShowStop, type StopCounts } from "../../utils/turn-stops.js";
	import type { TurnEconomics } from "../../utils/turns.js";
	import Button from "../ui/Button.svelte";
	import Menu from "../ui/Menu.svelte";
	import MenuGroup from "../ui/MenuGroup.svelte";
	import MenuItem from "../ui/MenuItem.svelte";
	import MenuRadioGroup from "../ui/MenuRadioGroup.svelte";
	import MenuRadioItem from "../ui/MenuRadioItem.svelte";
	import MenuSeparator from "../ui/MenuSeparator.svelte";
	import Tabs from "../ui/Tabs.svelte";
	import QuotaMeter from "../ui/QuotaMeter.svelte";

	/** running: the turn's running and checking tasks, which the Tasks badge counts. */
	let { panel, counts, bill, running, onlevelchange, changes }: { panel: TurnPanelState; counts: StopCounts; bill: TurnEconomics; running: number; onlevelchange: () => void; changes?: Snippet } = $props();
	// The widest row (stops with counts, Q&A, override dot, ⋯, $0.1234, ctx 32%) first fits at
	// 709px on macOS and 708px on Linux; NarrowCardMenu pins this. Real cards top out at 712px.
	const TABS_MIN_WIDTH = 710;
	// The Tasks tab with a two-digit badge adds 88px; NarrowCardMenuWithTasks pins it. A row of one
	// stop stays well under TABS_MIN_WIDTH with it.
	const TASKS_TAB_WIDTH = 88;
	let width = $state(0);
	const minWidth = $derived(TABS_MIN_WIDTH + (panel.hasTasks && panel.stops.length > 1 ? TASKS_TAB_WIDTH : 0));
	const layout = $derived<"tabs" | "menu">((sessionViewState.compact || (width > 0 && width < minWidth)) &&(panel.stops.length > 1 || panel.hasHandBacks || panel.hasTasks) ? "menu" : "tabs");
	const active = $derived.by(() => {
		const view = panel.view;
		switch (view.kind) {
			case "collapsed": return "log" as const;
			case "open": {
				const tab = view.view;
				switch (tab.kind) {
					case "show": return tab.stop;
					case "qa": case "usage": case "tasks": return tab.kind;
					default: return assertNever(tab);
				}
			}
			default: return assertNever(view);
		}
	});
	const billDetail = $derived<"cost" | "context">(!sessionViewState.compact && panel.phase === "settled" ? "context" : "cost");
	const options = $derived([...(layout === "tabs" ? panel.stops : []).map((stop) => ({
		value: stop,
		label: panel.stops.length === 1 && stop === "log" ? STOPS.log.tab : STOPS[stop].short,
		...(stop === "log" && panel.stops.length > 1 ? { groupLabel: "Every step" } : {}),
	})), ...(layout === "tabs" && panel.hasHandBacks ? [{ value: "qa" as const, label: "Q&A", groupLabel: "Q&A" }] : []), ...(layout === "tabs" && panel.hasTasks ? [{ value: "tasks" as const, label: "Tasks", groupLabel: "Tasks" }] : []), { value: "usage" as const, label: "Usage", groupLabel: "Usage" }]);
	let defaultState = $state<{ kind: "idle" } | { kind: "saving" } | { kind: "failed"; message: string }>({ kind: "idle" });
	function show(stop: ShowStop) {
		panel.show(stop);
		if (stop !== "log") onlevelchange();
	}
	function resetLevel() {
		panel.resetLevel();
		onlevelchange();
	}
	async function makeDefault() {
		defaultState = { kind: "saving" };
		try { await panel.makeDefault(); defaultState = { kind: "idle" }; }
		catch { defaultState = { kind: "failed", message: "Couldn't save the default. Try again." }; }
	}
</script>

{#snippet stopContent(stop: ShowStop, label: string)}
	<span>{label}</span>{#if stop !== "final"}<small class="font-mono text-[10.5px] text-text-muted">{counts[stop]}</small>{/if}
	{#if panel.overridden && active === stop}<i class="size-[6px] rounded-full bg-accent" data-testid="surfacing-level-default-dot" title="Overrides the default level"></i>{/if}
{/snippet}

<!-- "3 running": the Tasks tab's badge, gone at zero. -->
{#snippet badge()}
	{#if running > 0}<span data-testid="turn-tasks-badge" class="inline-flex items-center gap-[5px] font-mono text-[10.5px] text-text-muted"><i class="task-pulse size-[6px] rounded-full bg-current text-accent" aria-hidden="true"></i>{running}<span class="sr-only">{" running"}</span></span>{/if}
{/snippet}

{#snippet defaultItems()}
	<MenuItem disabled={defaultState.kind === "saving"} onselect={makeDefault}>Make default</MenuItem>
	<MenuItem disabled={!panel.overridden || defaultState.kind === "saving"} onselect={resetLevel}>Back to default</MenuItem>
{/snippet}

<div bind:clientWidth={width} data-testid="turn-show-bar" data-layout={layout} class="flex flex-wrap items-center gap-[4px] rounded-b-[13px] border-t border-border bg-turn-bg px-[12px]">
	{#if layout === "tabs"}
		{#if panel.stops.length > 1}<span class="mr-[4px] text-[11.5px] text-text-muted">Show</span>{/if}
	{:else}
		<Menu ariaLabel="Show, least to most" presentation="popover" side="bottom" align="start">
			{#snippet trigger({ props })}
				<Button {...props} variant="ghost" size="content" tone="secondary" touchTarget class="-mx-[6px] min-h-[36px] gap-[6px] px-[6px] text-[12px]" data-testid="surfacing-level" ariaLabel="Show messages">{active === "usage" ? "Show ⌄" : `Show · ${active === "qa" ? "Q&A" : active === "tasks" ? "Tasks" : STOPS[active].menu} ⌄`}{#if panel.overridden && active !== "usage" && active !== "qa" && active !== "tasks"}<i class="size-[6px] rounded-full bg-accent" data-testid="surfacing-level-default-dot" title="Overrides the default level"></i>{/if}{@render badge()}</Button>
			{/snippet}
			<MenuGroup label="Show, least to most">
				<MenuRadioGroup value={active}>
					{#each panel.stops as stop (stop)}
						{#if stop === "log"}<MenuSeparator />{/if}
						<MenuRadioItem value={stop} aria-label={STOPS[stop].menu} textValue={STOPS[stop].menu} indicatorPosition="leading" onselect={() => show(stop)}>
							<span class="flex items-center justify-between gap-[16px] font-medium">
								<span class="inline-flex items-center gap-[6px]">{STOPS[stop].menu}{#if panel.overridden && active === stop}<i class="size-[6px] rounded-full bg-accent" data-testid="surfacing-level-default-dot" title="Overrides the default level"></i>{/if}</span>
								{#if stop !== "final"}<small class="font-mono text-[10.5px] text-text-muted">{counts[stop]}</small>{/if}
							</span>
							<span class="block text-[10.5px] text-text-muted">{STOPS[stop].description}</span>
						</MenuRadioItem>
					{/each}
					{#if panel.hasHandBacks || panel.hasTasks}<MenuSeparator />{/if}
					{#if panel.hasHandBacks}<MenuRadioItem value="qa" aria-label="Q&A" textValue="Q&A" indicatorPosition="leading" onselect={() => panel.qa()}>Q&A</MenuRadioItem>{/if}
					{#if panel.hasTasks}<MenuRadioItem value="tasks" aria-label="Tasks" textValue="Tasks" indicatorPosition="leading" onselect={() => panel.tasks()}><span class="inline-flex items-center gap-[8px]">Tasks{@render badge()}</span></MenuRadioItem>{/if}
				</MenuRadioGroup>
			</MenuGroup>
			{#if panel.stops.length > 1}
				<MenuSeparator />
				{@render defaultItems()}
			{/if}
		</Menu>
	{/if}
	<!-- bits' Tabs.Root takes no class; this lets the tab row shrink and scroll in a narrow card. -->
	<div class="min-w-0 max-w-full">
		<Tabs variant="footer" value={active} {options} label="Show" data-testid={layout === "tabs" && panel.stops.length > 1 ? "surfacing-level" : undefined} onValueChange={(stop) => { if (stop === "usage") panel.usage(); else if (stop === "qa") panel.qa(); else if (stop === "tasks") panel.tasks(); else show(stop); }}>
			{#snippet optionContent(option)}{#if option.value === "usage"}Usage{:else if option.value === "qa"}Q&A{:else if option.value === "tasks"}<span class="inline-flex items-center gap-[6px]">Tasks{@render badge()}</span>{:else}{@render stopContent(option.value, option.label)}{/if}{/snippet}
		</Tabs>
	</div>
	{#if layout === "tabs" && panel.stops.length > 1}
		<Menu ariaLabel="Default level" presentation="popover" side="top" align="end">
			{#snippet trigger({ props })}
				<Button {...props} variant="ghost" size="content" tone="muted" touchTarget class="min-h-[36px] px-[6px] text-[12px]" ariaLabel="Default level" data-testid="turn-show-defaults">⋯</Button>
			{/snippet}
			{@render defaultItems()}
		</Menu>
	{/if}
	{@render changes?.()}
	<span class="turn-meta ml-auto inline-flex items-center gap-[10px] whitespace-nowrap py-[6px] font-mono text-[11.5px] text-text-secondary">
		<span>{bill.cost === undefined ? "Cost unavailable" : `$${bill.cost.toFixed(billDetail === "context" ? 4 : 2)}`}</span>
		{#if billDetail === "context" && bill.context}<QuotaMeter used={bill.context.pct} caption={`${bill.context.pct}%`} labelPrefix="ctx" size="sm" gap={5} />{/if}
	</span>
	{#if defaultState.kind === "failed"}<p role="alert" class="w-full pb-[6px] text-[12px] text-error">{defaultState.message}</p>{/if}
</div>
