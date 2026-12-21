<!-- The Question dock: the docked request's asker, question and options, joined above the
     composer, which answers it (AnswerComposer, or EditComposer while a sent message is
     edited). Every pick and draft is the answering module's. -->

<script lang="ts" module>
	/** Brings the dock into view and focuses its Answer box, or its first option
	 *  while an edit holds the composer. The ? pin and Asked row call it. */
	export function focusDock(): void {
		const dock = document.querySelector<HTMLElement>('[data-testid="question-dock"]');
		if (!dock) return;
		dock.scrollIntoView({ block: "nearest" });
		const target = document.querySelector<HTMLElement>("#answer-input:not(:disabled)") ?? dock.querySelector<HTMLElement>("input:not(:disabled)");
		target?.focus({ preventScroll: true });
	}
</script>

<script lang="ts">
	import { isKnownDriverKind } from "../../../contracts/provider-instance.js";
	import {
		answerState,
		chooseOption,
		declineQuestion,
		pickOption,
		questionHeader,
		setDockForm,
		showQuestion,
	} from "../../stores/answering.svelte.js";
	import { getDriverTraits } from "../../stores/instance.svelte.js";
	import { answerFor, answerKey } from "../../stores/permissions.svelte.js";
	import type { QuestionRequest } from "../../types.js";
	import { getProviderPresentation } from "../../utils/provider-presentation.js";
	import HarnessLogo from "../model/HarnessLogo.svelte";
	import Button from "../ui/Button.svelte";
	import Checkbox from "../ui/Checkbox.svelte";
	import ChoiceLabel from "../ui/ChoiceLabel.svelte";
	import ComposerStrip from "../ui/ComposerStrip.svelte";
	import Radio from "../ui/Radio.svelte";
	import Tabs from "../ui/Tabs.svelte";
	import TextButton from "../ui/TextButton.svelte";

	let { request, more, asker, error, onsend }: {
		request: QuestionRequest;
		/** How many other requests wait behind this one. */
		more: number;
		/** The child session's title when a family child asks. */
		asker?: string | undefined;
		/** The last failed send's line, cleared by the next send. */
		error: string | null;
		onsend: (sending: Promise<void>, fallback: string) => void;
	} = $props();
	const id = $props.id();

	const progress = $derived(answerState(request));
	const tab = $derived(progress.tab);
	const question = $derived(request.questions[tab]);
	const sending = $derived(answerFor(answerKey(request)) !== undefined);
	const expanded = $derived(progress.form === "expanded");
	const provider = $derived(getProviderPresentation(request.providerId)?.label ?? "Agent");
	const canSkip = $derived(getDriverTraits(request.providerId)?.supportsQuestionSkip ?? false);
	const isPicked = (label: string) => progress.questions[tab]?.selected.includes(label) ?? false;
	const tabNames = $derived(request.questions.map((q, i) => (q.header ? questionHeader(q.header) : `Question ${i + 1}`)));
	// The tick is drawn; the name says it.
	const tabs = $derived(tabNames.map((name, i) => ({ value: String(i), label: progress.questions[i]?.answered ? `${name}, answered` : name, testId: "question-dock-tab" })));

	function choose(label: string) {
		if (question?.multiSelect) chooseOption(request, tab, label);
		else onsend(pickOption(request, tab, label), "No response from server. You can try again, or send a follow-up message to continue.");
	}
</script>

{#if question}
	<ComposerStrip variant="dock" data-testid="question-dock" data-question-tool-id={request.toolId}>
		<div class="flex min-h-[26px] min-w-0 items-center gap-[8px]">
			{#if isKnownDriverKind(request.providerId)}<HarnessLogo driver={request.providerId} size={18} />{/if}
			<span data-testid="question-dock-asker" class:shrink-0={!asker} class="min-w-0 truncate text-[12.5px] font-medium text-text-secondary">{provider} asks{#if asker}<span class="text-text-muted">{` · ${asker}`}</span>{/if}</span>
			{#if expanded && tabs.length > 1}
				<!-- The tabs give way first, scrolling, before the asker truncates. -->
				<div class="min-w-0 shrink-[999]">
					<Tabs variant="question" label="Questions" value={String(tab)} options={tabs} data-testid="question-dock-tabs" onValueChange={(value) => showQuestion(request, Number(value))}>
						{#snippet optionContent(option)}
							{#if progress.questions[Number(option.value)]?.answered}<span aria-hidden="true">✓</span>{/if}{tabNames[Number(option.value)]}
						{/snippet}
					</Tabs>
				</div>
				<span class="grow"></span>
			{:else if expanded}
				{#if question.header}<span data-testid="question-dock-header" class="truncate font-mono text-[10.5px] font-semibold tracking-[.04em] text-text-muted uppercase">{questionHeader(question.header)}</span>{/if}
				<span class="grow"></span>
			{:else}
				<span class="min-w-0 flex-[0_1_auto] truncate text-[13px] font-medium">{question.question}</span>
				<span class="grow"></span>
			{/if}
			{#if more > 0}<span data-testid="question-dock-more" class="shrink-0 whitespace-nowrap text-[12px] text-text-muted">+{more} more</span>{/if}
			<Button variant="ghost" size="sm" iconOnly icon={expanded ? "chevron-down" : "chevron-up"} ariaLabel={expanded ? "Collapse question" : "Expand question"} aria-expanded={expanded} aria-controls="{id}-body" data-testid="question-dock-toggle" touchTarget onclick={() => setDockForm(request, expanded ? "strip" : "expanded")} />
			{#if canSkip}
				<TextButton tone="secondary" touchTarget disabled={sending} class="question-dock-skip text-[13px] font-medium" data-testid="question-dock-skip" onclick={() => onsend(declineQuestion(request), "Could not skip this question.")}>Skip</TextButton>
			{/if}
		</div>
		{#if expanded}
			<div id="{id}-body" class="question-dock-body">
				<div id="{id}-question" data-testid="question-dock-question" class="mt-[6px] text-[13.5px] font-medium">{question.question}</div>
				{#if question.options.length > 0}
					<div role={question.multiSelect ? "group" : "radiogroup"} aria-labelledby="{id}-question" class="mt-[8px] flex flex-col gap-[6px]">
						{#each question.options as option, index (option.label)}
							{@const optionId = `${id}-option-${index}`}
							<ChoiceLabel class="question-dock-option" forId={optionId} selected={isPicked(option.label)} disabled={sending}>
								{#if question.multiSelect}
									<Checkbox id={optionId} name="{id}-options" value={option.label} checked={isPicked(option.label)} disabled={sending} data-testid="question-dock-option" onchange={() => choose(option.label)} />
								{:else}
									<Radio id={optionId} name="{id}-options" value={option.label} checked={isPicked(option.label)} disabled={sending} data-testid="question-dock-option" onchange={() => choose(option.label)} />
								{/if}
								<span class="flex min-w-0 flex-col gap-[2px]">
									<span class="text-[13px] font-medium text-text">{option.label}</span>
									{#if option.description}<span class="text-[12px] font-normal text-text-muted">{option.description}</span>{/if}
								</span>
							</ChoiceLabel>
						{/each}
					</div>
				{/if}
				{#if error}
					<div role="alert" data-testid="question-dock-error" class="mt-[8px] rounded-[6px] border border-error/20 bg-error/10 px-[12px] py-[8px] text-[12px] text-error">{error}</div>
				{/if}
			</div>
		{/if}
	</ComposerStrip>
{/if}
