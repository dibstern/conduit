<!-- The Question dock: the docked request's asker, question and options, joined above the
     composer, which answers it (AnswerComposer, or EditComposer while a sent message is
     edited). In strip form it is one line over the normal composer; expanding it turns
     the composer to Answer mode. Every pick, draft and form is the answering module's.
     On a short phone the open keyboard draws an expanded dock as its strip; that fold is
     the dock's own display and never changes the form. -->

<script lang="ts" module>
	import { tick } from "svelte";
	import { setDockForm } from "../../stores/answering.svelte.js";
	import type { QuestionRequest } from "../../types.js";

	/** Expands the request's dock, brings it into view and focuses its Answer box,
	 *  or its first option while an edit holds the composer. The ? pin and Asked
	 *  row call it. */
	export async function focusDock(request: QuestionRequest): Promise<void> {
		setDockForm(request, "expanded");
		await tick();
		const dock = document.querySelector<HTMLElement>('[data-testid="question-dock"]');
		if (!dock) return;
		dock.scrollIntoView({ block: "nearest" });
		const target = document.querySelector<HTMLElement>("#answer-input:not(:disabled)") ?? dock.querySelector<HTMLElement>("input:not(:disabled)");
		target?.focus({ preventScroll: true });
	}
</script>

<script lang="ts">
	import type { Attachment } from "svelte/attachments";
	import { MediaQuery } from "svelte/reactivity";
	import { isKnownDriverKind } from "../../../contracts/provider-instance.js";
	import {
		answerState,
		chooseOption,
		declineQuestion,
		pickOption,
		primaryLabels,
		questionHeader,
		runPrimaryAction,
		showQuestion,
	} from "../../stores/answering.svelte.js";
	import { getDriverTraits } from "../../stores/instance.svelte.js";
	import { answerFor, answerKey } from "../../stores/permissions.svelte.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { renderQuestion } from "../../utils/markdown.js";
	import { getProviderPresentation } from "../../utils/provider-presentation.js";
	import { scrollFade } from "../../utils/scroll-fade.js";
	import HarnessLogo from "../model/HarnessLogo.svelte";
	import Button from "../ui/Button.svelte";
	import Checkbox from "../ui/Checkbox.svelte";
	import ChoiceLabel from "../ui/ChoiceLabel.svelte";
	import ComposerStrip from "../ui/ComposerStrip.svelte";
	import Icon from "../ui/Icon.svelte";
	import Radio from "../ui/Radio.svelte";
	import Tabs from "../ui/Tabs.svelte";
	import TextButton from "../ui/TextButton.svelte";

	let { request, more, asker, error, overEdit = false, onsend }: {
		request: QuestionRequest;
		/** How many other requests wait behind this one. */
		more: number;
		/** The child session's title when a family child asks. */
		asker?: string | undefined;
		/** The last failed send's line, cleared by the next send. */
		error: string | null;
		/** An edit of a sent message holds the composer, so the dock carries the primary action. */
		overEdit?: boolean;
		onsend: (sending: Promise<void>, fallback: string) => void;
	} = $props();
	const id = $props.id();

	const progress = $derived(answerState(request));
	const tab = $derived(progress.tab);
	const question = $derived(request.questions[tab]);
	const sending = $derived(answerFor(answerKey(request)) !== undefined);
	const expanded = $derived(progress.form === "expanded");
	/** Short enough that the open keyboard leaves no room for the whole dock. */
	const short = new MediaQuery("(max-height: 700px)");
	/** A tap unfolds the keyboard's strip until the keyboard next opens or closes. */
	let unfolded = $derived.by(() => {
		void sessionViewState.keyboardOpen;
		return false;
	});
	/** A short phone with the keyboard up draws the expanded dock as its strip. Display
	 *  only: the form stays expanded, so Answer mode and its text stay while typing. */
	const folded = $derived(expanded && sessionViewState.compact && sessionViewState.keyboardOpen && short.current && !unfolded);
	const open = $derived(expanded && !folded);
	const provider = $derived(getProviderPresentation(request.providerId)?.label ?? "Agent");
	const canSkip = $derived(getDriverTraits(request.providerId)?.supportsQuestionSkip ?? false);
	const isPicked = (label: string) => progress.questions[tab]?.selected.includes(label) ?? false;
	const tabNames = $derived(request.questions.map((q, i) => (q.header ? questionHeader(q.header) : `Question ${i + 1}`)));
	// The tick is drawn; the name says it.
	const tabs = $derived(tabNames.map((name, i) => ({ value: String(i), label: progress.questions[i]?.answered ? `${name}, answered` : name, testId: "question-dock-tab" })));
	const isAsync = $derived(request.delivery === "async");
	/** A lone single-select offers its options as chips on the strip; a set, a
	 *  multi-select or the phone has none. */
	const chips = $derived(
		request.questions.length === 1 && question && !question.multiSelect && !sessionViewState.compact ? question.options : [],
	);

	/** How many chips fit on the strip's one line; the rest hide. */
	let fitting = $state(Number.POSITIVE_INFINITY);
	const fitChips: Attachment<HTMLElement> = (row) => {
		const measure = () => {
			const shown = [...row.children] as HTMLElement[];
			const top = shown[0]?.offsetTop ?? 0;
			const index = shown.findIndex((chip) => chip.offsetTop > top || chip.offsetLeft + chip.offsetWidth > row.clientWidth);
			fitting = index === -1 ? shown.length : index;
		};
		// Hidden chips keep their boxes, so hiding them never resizes the row.
		const observer = new ResizeObserver(measure);
		observer.observe(row);
		return () => observer.disconnect();
	};

	/** The page height in view. iOS's keyboard shrinks only the visual viewport, never
	 *  dvh; times its scale, so a pinch zoom changes nothing. */
	const heightInView = () => (window.visualViewport ? window.visualViewport.height * window.visualViewport.scale : window.innerHeight);
	let visibleHeight = $state(heightInView());
	$effect(() => {
		const viewport = window.visualViewport ?? window;
		const measure = () => (visibleHeight = heightInView());
		viewport.addEventListener("resize", measure);
		return () => viewport.removeEventListener("resize", measure);
	});
	/** The question and options scroll past this, so the dock's controls and the Answer box stay on screen. */
	const bodyMax = $derived(Math.min(384, Math.round(visibleHeight * 0.4)));
	const shown = $derived(`${request.toolId}:${tab}`);
	/** Each question starts at its top. Not a {#key}: rebuilding the options would drop their focus. */
	const scrollFromTop: Attachment<HTMLElement> = (body) => {
		void shown;
		body.scrollTop = 0;
		return scrollFade(body);
	};
</script>

{#if question}
	<!-- A tap on the folded strip keeps the Answer box focused, so the keyboard stays up. -->
	<ComposerStrip variant="dock" collapsed={!open} onmousedown={folded ? (event) => event.preventDefault() : undefined} data-testid="question-dock" data-form={progress.form} data-question-tool-id={request.toolId}>
		<div class="flex min-h-[26px] min-w-0 grow items-center gap-[8px]">
			{#if isAsync && !expanded}
				<span class="flex shrink-0 items-center gap-[6px] text-[12.5px] text-text-secondary"><Icon name="message-square" size={14} class="text-warning" />Answer anytime</span>
			{:else}
				{#if isKnownDriverKind(request.providerId)}<HarnessLogo driver={request.providerId} size={18} />{/if}
				<span data-testid="question-dock-asker" class:shrink-0={!asker} class="min-w-0 truncate text-[12.5px] font-medium text-text-secondary">{provider} asks{#if asker}<span class="text-text-muted">{` · ${asker}`}</span>{/if}</span>
			{/if}
			{#if open && tabs.length > 1}
				<!-- The tabs give way first, scrolling, before the asker truncates. -->
				<div class="min-w-0 shrink-[999]">
					<Tabs variant="question" label="Questions" value={String(tab)} options={tabs} data-testid="question-dock-tabs" onValueChange={(value) => showQuestion(request, Number(value))}>
						{#snippet optionContent(option)}
							{#if progress.questions[Number(option.value)]?.answered}<span aria-hidden="true">✓</span>{/if}{tabNames[Number(option.value)]}
						{/snippet}
					</Tabs>
				</div>
				<span class="grow"></span>
			{:else if open}
				{#if question.header}<span data-testid="question-dock-header" class="truncate font-mono text-[10.5px] font-semibold tracking-[.04em] text-text-muted uppercase">{questionHeader(question.header)}</span>{/if}
				<span class="grow"></span>
			{:else}
				<!-- The question gives way first, down to a floor; then the chips that don't fit hide. -->
				<TextButton tone="inherit" class="min-w-[96px] shrink-[1000] truncate text-left text-[13px] font-medium" data-testid="question-strip-question" onclick={() => (folded ? (unfolded = true) : void focusDock(request))}>{question.question}</TextButton>
				<span class="grow"></span>
				<!-- Keyed so new chips are measured again; their row may keep its size. -->
				{#key chips}
					{#if chips.length > 0}
						<div class="relative -m-[2px] flex h-[28px] min-w-0 flex-wrap gap-[6px] overflow-hidden p-[2px]" {@attach fitChips}>
							{#each chips as option, index (option.label)}
								<Button variant="chip" size="chip" class={index < fitting ? "" : "invisible"} data-testid="question-strip-chip" onclick={() => { chooseOption(request, tab, option.label); void focusDock(request); }}>{option.label}</Button>
							{/each}
						</div>
					{/if}
				{/key}
			{/if}
			{#if more > 0}<span data-testid="question-dock-more" class="shrink-0 whitespace-nowrap text-[12px] text-text-muted">+{more} more</span>{/if}
			<Button variant="ghost" size="content" iconOnly iconSize={14} class="size-[26px] shrink-0 rounded-[7px]" icon={open ? "chevron-down" : "chevron-up"} ariaLabel={open ? "Collapse question" : "Expand question"} aria-expanded={open} aria-controls="{id}-body" data-testid="question-dock-toggle" touchTarget onclick={() => (folded ? (unfolded = true) : setDockForm(request, expanded ? "strip" : "expanded"))} />
			{#if isAsync}
				<Button variant="ghost" size="content" iconOnly iconSize={14} class="size-[26px] shrink-0 rounded-[7px]" icon="x" ariaLabel="Dismiss question" disabled={sending} data-testid="question-dock-dismiss" touchTarget onclick={() => onsend(declineQuestion(request), "Could not dismiss this question.")} />
			{:else if open && canSkip}
				<TextButton tone="secondary" touchTarget disabled={sending} class="question-dock-skip text-[13px] font-medium" data-testid="question-dock-skip" onclick={() => onsend(declineQuestion(request), "Could not skip this question.")}>Skip</TextButton>
			{/if}
			{#if overEdit && open && progress.ready}
				<TextButton tone="secondary" touchTarget class="text-[13px] font-medium" data-testid="question-dock-primary" onclick={() => onsend(runPrimaryAction(request), "No response from server. You can try again.")}>{primaryLabels[progress.action]}</TextButton>
			{/if}
		</div>
		{#if open}
			<!-- The padding keeps focus rings unclipped. -->
			<div id="{id}-body" data-testid="question-dock-body" class="relative -mx-[3px] -mb-[3px] overflow-y-auto overscroll-contain px-[3px] pb-[3px]" style:max-height="{bodyMax}px" {@attach scrollFromTop}>
				<div id="{id}-question" data-testid="question-dock-question" class="md-content mt-[6px] text-[13.5px] font-medium">{@html renderQuestion(question.question)}</div>
				{#if question.options.length > 0}
					<div role={question.multiSelect ? "group" : "radiogroup"} aria-labelledby="{id}-question" class="mt-[8px] flex flex-col gap-[6px]">
						{#each question.options as option, index (option.label)}
							{@const optionId = `${id}-option-${index}`}
							<ChoiceLabel class="question-dock-option" forId={optionId} selected={isPicked(option.label)} disabled={sending}>
								{#if question.multiSelect}
									<Checkbox id={optionId} name="{id}-options" value={option.label} checked={isPicked(option.label)} disabled={sending} data-testid="question-dock-option" onchange={() => pickOption(request, tab, option.label)} />
								{:else}
									<Radio id={optionId} name="{id}-options" value={option.label} checked={isPicked(option.label)} disabled={sending} data-testid="question-dock-option" onchange={() => pickOption(request, tab, option.label)} />
								{/if}
								<span class="flex min-w-0 flex-col gap-[2px]">
									<span class="text-[13px] font-medium text-text">{option.label}</span>
									{#if option.description}<span class="text-[12px] font-normal text-text-muted">{option.description}</span>{/if}
								</span>
							</ChoiceLabel>
						{/each}
					</div>
				{/if}
			</div>
		{/if}
		{#if error}
			<div role="alert" data-testid="question-dock-error" class="mt-[8px] basis-full rounded-[6px] border border-error/20 bg-error/10 px-[12px] py-[8px] text-[12px] text-error">{error}</div>
		{/if}
	</ComposerStrip>
{/if}
