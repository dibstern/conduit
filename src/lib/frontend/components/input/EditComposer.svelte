<!-- The composer while a sent message is edited. It holds the edit's own draft, so the
     session's synced composer draft is untouched however the edit ends. Sending rewinds to
     before the message and sends this text from there; attachments, model and mode are the
     message's and the session's, so their controls are hidden. -->

<script lang="ts">
	import {
		cancelMessageMove,
		type MessageMove,
		sendMessageMove,
	} from "../../stores/message-move.svelte.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { formatClockTime } from "../../utils/format.js";
	import Button from "../ui/Button.svelte";
	import ComposerFrame from "../ui/ComposerFrame.svelte";
	import ComposerStrip from "../ui/ComposerStrip.svelte";
	import Icon from "../ui/Icon.svelte";
	import Textarea from "../ui/Textarea.svelte";
	import TextButton from "../ui/TextButton.svelte";

	let { move, enterSends }: {
		move: MessageMove;
		/** False on phones, where Enter starts a new line and Send is tapped. */
		enterSends: boolean;
	} = $props();

	let field = $state<HTMLTextAreaElement>();
	$effect(() => {
		if (!field) return;
		field.focus();
		field.setSelectionRange(field.value.length, field.value.length);
	});

	function onkeydown(event: KeyboardEvent) {
		if (event.isComposing) return;
		if (event.key === "Escape" && !move.sending) {
			event.preventDefault();
			cancelMessageMove();
		} else if (event.key === "Enter" && !event.shiftKey && (enterSends || event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			void sendMessageMove();
		}
	}
</script>

<ComposerStrip tone="accent" data-testid="message-edit-strip">
	<div class="flex items-center gap-[7px] font-medium text-accent">
		<Icon name="pencil" size={12} class="shrink-0" />
		<span class="min-w-0 flex-1 truncate">Editing your message{move.sentAt === undefined ? "" : ` from ${formatClockTime(move.sentAt)}`}</span>
		<TextButton tone="accent" touchTarget disabled={move.sending} onclick={() => cancelMessageMove()}>Cancel</TextButton>
	</div>
</ComposerStrip>
<ComposerFrame editing compact={sessionViewState.compact} data-testid="message-edit">
	<Textarea bind:element={field} bind:value={move.draft} chrome="bare" size="content" rows={3} aria-label="Edit message" enterkeyhint={enterSends ? "send" : "enter"} class="composer-text-metrics max-h-[var(--composer-field-max,120px)] w-full resize-none" {onkeydown} />
	<div class="flex justify-end">
		<Button variant="inverse" size="composer-action" iconOnly icon="arrow-up" iconSize={17} title="Send edit" ariaLabel="Send edit" touchTarget disabled={move.sending || !move.draft.trim()} onclick={() => void sendMessageMove()} />
	</div>
</ComposerFrame>
