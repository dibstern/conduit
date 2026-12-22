<!-- The composer in Answer mode, under the Question dock. Its box is the docked question's
     typed answer in the answering module; the session's draft is parked, untouched, until
     the request leaves. Attachments, menus, model, mode and steering are the draft's, so
     they are absent. A running turn keeps Stop. -->

<script lang="ts">
	import { tick, untrack } from "svelte";
	import { getProviderDriver, isKnownDriverKind } from "../../../contracts/provider-instance.js";
	import { answerState, forgetSecrets, runPrimaryAction, writeText } from "../../stores/answering.svelte.js";
	import { answerFor, answerKey } from "../../stores/permissions.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { stop, turn } from "../../stores/turn.svelte.js";
	import type { QuestionRequest } from "../../types.js";
	import Button from "../ui/Button.svelte";
	import ComposerFrame from "../ui/ComposerFrame.svelte";
	import ComposerSendGroup from "../ui/ComposerSendGroup.svelte";
	import Menu from "../ui/Menu.svelte";
	import MenuItem from "../ui/MenuItem.svelte";
	import Textarea from "../ui/Textarea.svelte";
	import TextInput from "../ui/TextInput.svelte";

	let { request, parked, enterSends, onsend, onmessage }: {
		request: QuestionRequest;
		/** The session's draft has text or attachments waiting. */
		parked: boolean;
		/** False on phones, where Enter starts a new line and Answer is tapped. */
		enterSends: boolean;
		onsend: (sending: Promise<void>, fallback: string) => void;
		/** Send text as a normal message; resolves whether it was sent. Absent where
		 *  no message would reach the asker (a child's question docked in its parent). */
		onmessage?: ((text: string) => Promise<boolean>) | undefined;
	} = $props();

	const progress = $derived(answerState(request));
	const question = $derived(request.questions[progress.tab]);
	const text = $derived(progress.questions[progress.tab]?.text ?? "");
	const sending = $derived(answerFor(answerKey(request)) !== undefined);
	const optionsOnly = $derived(!question?.custom && !question?.isSecret);
	const placeholder = $derived(optionsOnly ? "Choose an option above" : question?.isSecret ? "Type the secret answer" : "Type your own answer…");
	// Claude and Codex end the run on a new message, which leaves the question unanswered.
	const interrupts = $derived(isKnownDriverKind(request.providerId) && getProviderDriver(request.providerId)?.interactionSink === "permission-asking");
	const canMessage = $derived(onmessage !== undefined && !sending && !question?.isSecret && text.trim() !== "");

	let secretField = $state<HTMLInputElement>();
	let textField = $state<HTMLTextAreaElement>();
	let menuOpen = $state(false);

	// Docking takes focus only from the composer, or from nowhere.
	$effect(() => {
		const active = document.activeElement;
		if (!active || active === document.body || active.closest("#input-area")) (secretField ?? textField)?.focus();
	});
	// Keyed to the request, not its object: any approval update rebuilds every pending request.
	const key = $derived(answerKey(request));
	$effect(() => {
		void key;
		const shown = untrack(() => request);
		return () => {
			forgetSecrets(shown);
			void tick().then(() => {
				if (document.activeElement === document.body) document.getElementById("input")?.focus();
			});
		};
	});

	function answer() {
		onsend(runPrimaryAction(request), "No response from server. You can try again, or send a follow-up message to continue.");
	}

	function onkeydown(event: KeyboardEvent) {
		if (event.isComposing || event.key !== "Enter" || event.shiftKey) return;
		if (!enterSends && !event.metaKey && !event.ctrlKey) return;
		event.preventDefault();
		answer();
	}

	function sendAsMessage() {
		const { tab } = progress;
		const sent = text;
		void onmessage?.(sent).then((ok) => {
			if (ok && answerState(request).questions[tab]?.text === sent) writeText(request, tab, "");
		});
	}
</script>

<ComposerFrame joined compact={sessionViewState.compact} data-testid="answer-composer">
	{#if question?.isSecret}
		<TextInput bind:element={secretField} id="answer-input" type="password" autocomplete="off" chrome="bare" aria-label="Your answer" {placeholder} disabled={sending} value={text} class="composer-text-metrics w-full" oninput={(event) => writeText(request, progress.tab, event.currentTarget.value)} {onkeydown} />
	{:else}
		<Textarea bind:element={textField} id="answer-input" chrome="bare" size="content" rows={1} aria-label="Your answer" {placeholder} disabled={optionsOnly || sending} value={text} enterkeyhint={enterSends ? "send" : "enter"} class="composer-text-metrics max-h-[var(--composer-field-max,120px)] w-full resize-none" oninput={(event) => writeText(request, progress.tab, event.currentTarget.value)} {onkeydown} />
	{/if}
	<div class="flex items-center gap-[3px]">
		{#if parked}<span data-testid="answer-parked-hint" class="min-w-0 truncate text-[12px] text-text-muted">Your draft is saved</span>{/if}
		<span class="grow"></span>
		{#if turn().working && sessionState.currentId}
			{@const sessionId = sessionState.currentId}
			<Button variant="inverse" size="composer-action" title="Stop generating" ariaLabel="Stop generating" touchTarget class="mr-[3px]" onclick={() => void stop(sessionId)}>
				<i class="block size-[10px] rounded-[2px] bg-current"></i>
			</Button>
		{/if}
		<ComposerSendGroup>
			<Button variant="ghost" size="content" tone="inherit" hoverFill="none" id="answer-send" data-testid="answer-primary" class="h-full px-[12px] pl-[15px] text-[13px] font-semibold whitespace-nowrap touch-manipulation" disabled={sending || !progress.ready} onclick={answer}>
				{sending ? "Submitting…" : progress.action === "next" ? "Next" : progress.action === "submit" ? "Submit" : "Answer"}
			</Button>
			<Menu bind:open={menuOpen} presentation={sessionViewState.compact ? "sheet" : "popover"} side="top" align="end" ariaLabel="Answer options" class={sessionViewState.compact ? "px-[14px]" : "w-[320px] p-[5px]"} data-testid="answer-send-menu">
				{#snippet trigger({ props })}
					<Button {...props} variant="ghost" size="content" tone="inherit" hoverFill="none" iconOnly icon="chevron-down" iconSize={11} ariaLabel="Answer options" data-testid="composer-send-menu-trigger" class="h-full shrink-0 touch-manipulation" />
				{/snippet}
				<MenuItem density="compact" data-testid="answer-send-as-message" disabled={!canMessage} class="rounded-[7px]" onselect={sendAsMessage}>
					<span class="flex min-w-0 flex-col">
						<span>Send as a message instead</span>
						{#if interrupts}<span class="whitespace-normal text-[12px] text-text-secondary">Interrupts the agent; the question stays unanswered</span>{/if}
					</span>
				</MenuItem>
			</Menu>
		</ComposerSendGroup>
	</div>
</ComposerFrame>
