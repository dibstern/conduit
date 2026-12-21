<!-- Renders AskUserQuestion tool calls: interactive QuestionCard when active, -->
<!-- read-only summary when completed/historical. -->

<script lang="ts">
	import type { ToolMessage, QuestionRequest } from "../../types.js";
	import { answerFor, pendingQuestionFor, permissionsState } from "../../stores/permissions.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { clock } from "../../stores/clock.svelte.js";
	import { fmtDuration, isOpenHandBack } from "../../utils/turns.js";
	import { askedQuestions, docks, questionOutcome } from "../../utils/question-outcome.js";

	import Icon from "../ui/Icon.svelte";
	import ConduitMark from '../ui/ConduitMark.svelte';
	import QuestionCard from "./QuestionCard.svelte";
	import Surface from "../ui/Surface.svelte";
	import Button from "../ui/Button.svelte";

	let { message, presentation = "card", onopen }: {
		message: ToolMessage;
		presentation?: "card" | "log";
		onopen?: (() => void) | undefined;
	} = $props();
	let expanded = $state(false);

	// The question tool name is "AskUserQuestion" (mapped from "question").
	// When the question is active, render the interactive QuestionCard inline.
	// When completed/historical, show a read-only summary.

	const questionDataFromInput = $derived(askedQuestions(message.input));

	/**
	 * Match this tool message to a pending question from the permissions store.
	 * Returns the QuestionRequest if the question is genuinely pending (has a
	 * server-side que_ ID), or null if no match.
	 */
	const pendingQuestionRequest = $derived.by((): QuestionRequest | null => {
		const byId = pendingQuestionFor(message.id);
		if (byId) return byId;

		// Fallback: content-match against pending questions to find the correct que_ ID.
		// Scoped to the viewed session: pending questions outlive switches, and
		// another session's identical text must not bind (answers go by toolId).
		const fallbackQuestions = questionDataFromInput;
		// Completed questions need an exact request match: identical historical
		// wording cannot prove which async question is still pending.
		if (fallbackQuestions && isOpenHandBack(message)) {
			const contentMatch = permissionsState.pendingQuestions.find((pendingQuestion) => {
				if (pendingQuestion.sessionId !== sessionState.currentId) return false;
				if (pendingQuestion.questions.length !== fallbackQuestions.length) return false;
				return pendingQuestion.questions.every((question, i) => {
					const fallbackQuestion = fallbackQuestions[i];
					return fallbackQuestion && question.question === fallbackQuestion.question && question.header === fallbackQuestion.header;
				});
			});
			// Bound to this tool call, so its answer outlives the row (answerKey).
			if (contentMatch) return { ...contentMatch, toolUseId: message.id };
		}

		return null;
	});

	const isAsync = $derived(
		pendingQuestionRequest?.delivery === "async" ||
		(message.input as Record<string, unknown> | null | undefined)?.['delivery'] === "async",
	);

	/** The shared hand-back rule also covers completed, unanswered async questions. */
	const isQuestionActive = $derived(
		isOpenHandBack(message, pendingQuestionRequest) &&
			(pendingQuestionRequest !== null || questionDataFromInput !== null)
	);

	/** The Question dock answers it, so this row only points there. */
	const inDock = $derived(isQuestionActive && pendingQuestionRequest !== null && docks(pendingQuestionRequest));

	/**
	 * The question request used for the interactive QuestionCard.
	 * Prefers the pending question request (has genuine que_ ID for reply).
	 * Falls back to a synthetic QuestionRequest built from tool input data
	 * (uses the tool's message.id as toolId — the handler will try to
	 * resolve it via the API fallback).
	 */
	const questionRequest = $derived.by((): QuestionRequest | null => {
		if (pendingQuestionRequest) return pendingQuestionRequest;
		if (!questionDataFromInput) return null;
		return {
			toolId: message.id,
			sessionId: "",
			toolUseId: message.id,
			...(isAsync && { delivery: "async" }),
			questions: questionDataFromInput,
		};
	});

	/** Extract question data for read-only display.
	 *  Prefers the pending question request (accurate), falls back to tool input. */
	const questionData = $derived.by(() => {
		return pendingQuestionRequest?.questions ?? questionDataFromInput;
	});

	const outcome = $derived(questionOutcome(message));
	const answers = $derived("answers" in outcome ? outcome.answers : null);
	const rawAnswer = $derived("raw" in outcome ? outcome.raw : null);
	const answerDisplay = $derived(
		questionData?.some((question) => question.isSecret)
			? "Secret answer hidden"
			: rawAnswer,
	);
	/** A dock answer leaves with its approval row, often before the tool's result. */
	const sentAnswer = $derived.by(() => {
		const sent = answerFor(message.id)?.answer;
		return sent === "submitted" ? "Answered" : sent === "skipped" ? "Skipped" : null;
	});
	const running = $derived(!isAsync && message.status === "running");
	/** A blocking answer lives in its Answer message; an async one leads none,
	 *  so its row keeps it. Otherwise the row says when there is no answer, or
	 *  what the dock sent before the tool's result. An async dismiss is Codex's,
	 *  not the reader's, skip. */
	const settledTail = $derived(
		outcome.kind === "answered"
			? isAsync ? answerDisplay ?? answers?.map((answer) => answer.values.join(", ")).join("; ") : undefined
			: sentAnswer ?? (isOpenHandBack(message, pendingQuestionRequest)
				? undefined
				: outcome.kind === "declined" && !isAsync ? "Skipped" : "Not answered"),
	);
	const duration = $derived(message.createdAt === undefined || (!running && message.endedAt === undefined) ? undefined : Math.max(0, (message.endedAt ?? clock.now) - message.createdAt));
</script>

{#if presentation === "log"}
	<Button variant="ghost" size="transcript" layout="flow" tone="inherit" hoverFill="surface" aria-expanded={onopen ? undefined : expanded} data-testid="turn-hand-back-row" onclick={() => { if (onopen) onopen(); else expanded = !expanded; }}>
		<span class="shrink-0 text-text-muted" aria-hidden="true">?</span>
		{#if inDock && isAsync}
			<span class="truncate text-text-secondary">Asked {questionData?.[0]?.question}</span>
			<span data-testid="question-open" class="ml-auto shrink-0 text-text-dimmer">Open</span>
		{:else if inDock}
			<span class="truncate text-text-secondary">Asking {questionData?.[0]?.question}</span>
			<span data-testid="question-answer-below" class="shrink-0 text-text-dimmer">Answer below</span>
		{:else}
		<span class="flex min-w-0 items-baseline gap-[6px]" data-testid="turn-hand-back-label">
			<span class="shrink-0 text-text-secondary">{running && !sentAnswer ? "Asking" : "Asked"}</span>
			<span class="truncate font-mono text-mono-code text-text-dimmer">{questionData?.map((question) => question.question).join("; ") ?? "Input required"}</span>
			{#if settledTail}<span class="shrink-0 whitespace-nowrap text-text-dimmer">· {settledTail}</span>{/if}
		</span>
		{/if}
	</Button>
{/if}
{#if presentation === "card" || expanded}
<div class="min-w-0">
	<div class="question-tool-header flex items-center gap-[8px] h-[26px] text-[12.5px] text-text-muted">
		<span class="tool-status-icon shrink-0 text-text-dimmer"><Icon name="message-square" size={14} /></span>
		<span class="question-tool-verb shrink-0 font-normal">{running ? "Asking" : "Asked"}</span>
		<span class="question-tool-argument min-w-0 flex-1 truncate font-mono text-mono-code text-text-dimmer">{questionData?.[0]?.question ?? "Input required"}</span>
		{#if inDock && isAsync}<span data-testid="question-open" class="shrink-0 text-text-dimmer">Open</span>
		{:else if inDock}<span data-testid="question-answer-below" class="shrink-0 text-text-dimmer">Answer below</span>{/if}
		{#if duration !== undefined}<time class="ml-auto shrink-0 font-mono text-mono-time text-text-dimmer">{fmtDuration(duration)}</time>{/if}
		{#if running}<ConduitMark size={16} variant="running" />
		{:else if outcome.kind !== "declined" && message.status === "error"}<span class="shrink-0 text-error"><Icon name="circle-alert" size={12} /></span>{/if}
	</div>
{#if inDock}
	<!-- The Question dock holds the answer. -->
{:else if isQuestionActive && questionRequest}
	<QuestionCard request={questionRequest} inline synthetic={pendingQuestionRequest === null} />
{:else}
	<!-- Completed/historical question: show read-only summary -->
	<div class="pl-[22px] min-w-0">

		<!-- Question content (read-only) -->
		{#if questionData}
			<div class="pb-[8px]">
				{#each questionData as q, qIdx}
					<div class="question-tool-section" class:mt-2={qIdx > 0}>
						{#if q.header}
							<div class="text-mono-xs font-semibold text-text-dimmer font-mono mb-[2px]">
								{q.header.charAt(0).toUpperCase() + q.header.slice(1)}
							</div>
						{/if}
						<div class="text-[13px] text-text-secondary mb-[6px]">
							{q.question}
						</div>
						{#if q.options.length > 0}
							<div class="flex flex-col gap-1">
								{#each q.options as opt}
									{@const chosen = answers?.[qIdx]?.values.includes(opt.label)}
									<div class="question-tool-option flex items-baseline gap-[8px] px-[10px] py-[6px] rounded-[6px] text-[13px] font-medium bg-bg-surface" data-chosen={chosen ? "true" : undefined}>
										<span class="question-tool-option-control shrink-0 {chosen ? 'text-accent' : 'text-text-dimmer'}" class:question-tool-checkbox={q.multiSelect} aria-hidden="true"></span>
										<span class="question-tool-option-content flex min-w-0 flex-col gap-0.5">
											<span class="question-tool-option-label text-text-secondary font-medium text-[13px]">{opt.label}</span>
											{#if opt.description}
												<span class="text-text-muted text-[12px] font-normal">{opt.description}</span>
											{/if}
										</span>
										{#if chosen}<span class="question-chosen ml-auto self-center shrink-0 rounded-full bg-accent/16 text-accent text-[11.5px] leading-none font-semibold px-[8px] py-[2px]">Chosen</span>{/if}
									</div>
								{/each}
							</div>
						{/if}
						{#each (answers?.[qIdx]?.values ?? []).filter((answer) => !q.options.some((option) => option.label === answer)) as answer}
							<p class="question-free-answer text-[13px] text-text-secondary whitespace-pre-wrap my-[6px]">{answer}</p>
						{/each}
					</div>
				{/each}
			</div>
		{/if}

		<!-- Subtitle row -->
		<div
			class="tool-subtitle pb-[3px] text-[12px] text-text-dimmer"
		>
			{#if outcome.kind === "answered"}
				<span class="tool-subtitle-text">Answered ✓</span>
			{:else if isAsync && message.status !== "running"}
				<span class="tool-subtitle-text not-italic">Dismissed</span>
			{:else if outcome.kind === "declined"}
				<span class="tool-subtitle-text not-italic">Skipped</span>
			{:else if message.status === "error"}
				<span class="tool-subtitle-text text-error not-italic">Error</span>
			{:else if message.status === "running"}
				<span class="tool-subtitle-text">Waiting for answer…</span>
			{:else}
				<span class="tool-subtitle-text not-italic">Not answered</span>
			{/if}
		</div>

		<!-- Show answer when completed -->
		{#if rawAnswer !== null}
			<Surface
				variant="inset"
				radius="md"
				class="question-raw-answer font-mono text-mono-xs leading-[1.6] whitespace-pre-wrap break-all my-[4px] py-[8px] px-[10px] text-text-secondary max-h-[200px] overflow-y-auto mb-[8px]"
			>
				{answerDisplay}
			</Surface>
		{/if}
	</div>
{/if}
</div>

{/if}

<style>
	.question-tool-option-control {
		position: relative;
		width: 13px;
		height: 13px;
		border: 1.5px solid currentColor;
		border-radius: 50%;
		/* Empty controls share the label baseline, then center on its x-height. */
		transform: translateY(calc(50% - 0.5ex));
	}
	.question-tool-checkbox {
		border-radius: 3px;
	}
	[data-chosen="true"] .question-tool-option-control {
		background: currentColor;
	}
	[data-chosen="true"] .question-tool-option-control:not(.question-tool-checkbox) {
		box-shadow: inset 0 0 0 3px var(--color-bg-surface);
	}
	[data-chosen="true"] .question-tool-checkbox::after {
		content: "";
		position: absolute;
		left: 3px;
		top: 0;
		width: 4px;
		height: 7px;
		border: solid var(--color-bg);
		border-width: 0 1.5px 1.5px 0;
		transform: rotate(45deg);
	}
</style>
