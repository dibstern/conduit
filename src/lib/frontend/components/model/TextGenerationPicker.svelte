<script lang="ts">
	import { untrack } from "svelte";
	import type { TextGenerationSetting } from "../../../contracts/text-generation.js";
	import { discoveryState } from "../../stores/discovery.svelte.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import Button from "../ui/Button.svelte";
	import Dialog from "../ui/Dialog.svelte";
	import SettingsRow from "../ui/SettingsRow.svelte";
	import SheetChrome from "../ui/SheetChrome.svelte";
	import Surface from "../ui/Surface.svelte";
	import TextButton from "../ui/TextButton.svelte";
	import ModelSelectionPanel from "./ModelSelectionPanel.svelte";
	import { createModelSelectionState } from "./model-selection.svelte.js";
	import { createTextGenerationTarget } from "./text-generation-target.svelte.js";

	const ROWS = {
		titleGeneration: { testId: "title-generation", label: "Title generation", description: "Used to generate session titles for every project.", falling: "Titles use" },
		summaryGeneration: { testId: "summary-generation", label: "Turn summaries", description: "Used for turn, question and goal summaries in every project.", falling: "Summaries use" },
	} as const satisfies Record<TextGenerationSetting, unknown>;

	let { name }: { name: TextGenerationSetting } = $props();
	// The row never changes which setting it edits.
	const setting = untrack(() => createTextGenerationTarget(name));
	const row = $derived(ROWS[name]);
	const stored = $derived(discoveryState.textGeneration[name]);
	const target = setting.target;
	const selection = createModelSelectionState(() => target);
	const groupHeadingId = $props.id();
	const titleId = `${groupHeadingId}-title`;
	let open = $state(false);
	let view = $state("root");
	let searchQuery = $state("");
	let trigger: HTMLButtonElement | HTMLAnchorElement | undefined = $state();
	const selectedLabel = $derived(target.accounts.find((account) => account.id === target.pick.account)?.label ?? "Claude account");
	const parameterSummary = $derived(selection.parameters && !selection.variantUnavailable
		? selection.parameterRows.map((row) => `${row.title}: ${row.label}`).join(" · ")
		: target.pick.effort);
	const summary = $derived(`${selectedLabel} · ${selection.displayName}${parameterSummary ? ` · ${parameterSummary}` : ""}`);
</script>

<SettingsRow label={row.label} description={row.description} testId="settings-{row.testId}">
	{#snippet control()}
		<Button
			bind:element={trigger}
			variant="secondary"
			size="sm"
			ariaLabel="Choose {row.label.toLowerCase()} model"
			aria-haspopup="dialog"
			aria-expanded={open}
			data-testid="settings-{row.testId}-picker"
			class="max-w-[300px] max-md:max-w-[calc(100vw-100px)]"
			disabled={setting.saving}
			onclick={() => { view = "root"; searchQuery = ""; setting.refreshCatalog(); open = true; }}
		>
			<span class="truncate">{summary}</span>
		</Button>
		{#if stored.selection}
			<TextButton data-testid="settings-{row.testId}-reset" disabled={setting.saving} onclick={setting.reset}>Reset</TextButton>
		{/if}
	{/snippet}
</SettingsRow>
{#if stored.status === "missing" || stored.status === "invalid"}
	<p class="px-[14px] pb-[10px] text-[12px] leading-[1.4] text-text-muted" data-testid="settings-{row.testId}-problem" data-status={stored.status}>
		{stored.status === "missing" ? "The saved account is gone." : "The saved model is no longer available."} {row.falling} the default Claude account until you pick another.
	</p>
{/if}

<Dialog {open} onclose={() => (open = false)} labelledBy={titleId} placement={sessionViewState.compact ? "sheet" : "center"} returnFocus={() => trigger ?? null}>
	<SheetChrome active={sessionViewState.compact} maxHeight="85dvh" bottomPadding={30} safeAreaMode="max" bodyClass="flex flex-col">
		<Surface
			variant={sessionViewState.compact ? "bare" : "popover"}
			radius="none"
			elevation={sessionViewState.compact ? "none" : "popover"}
			id="{row.testId}-picker"
			data-testid="{row.testId}-picker"
			aria-busy={setting.saving || target.inventory.loading}
			class="model-dropdown flex flex-col overflow-hidden p-[6px] font-sans {sessionViewState.compact ? 'w-full min-h-0' : 'w-[404px] max-w-[90vw] max-h-[min(70vh,480px)] rounded-[16px]'}"
		>
			<ModelSelectionPanel {target} {titleId} {groupHeadingId} {selectedLabel} title={view === "root" ? row.label : "Model"} contextLabel="" bind:view bind:searchQuery>
				{#snippet subtitle()}
					<Button variant="ghost" size="content" iconOnly icon="x" iconSize={14} ariaLabel="Close {row.label.toLowerCase()} picker" class="ml-auto h-7 w-7 rounded-lg" onclick={() => (open = false)} />
				{/snippet}
				{#snippet modelNotice()}
					{#if target.inventory.error}<p class="px-[10px] py-2 text-[12px] text-error">{target.inventory.error}</p>{/if}
				{/snippet}
			</ModelSelectionPanel>
		</Surface>
	</SheetChrome>
</Dialog>
