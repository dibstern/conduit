<!-- The reader's answer to a blocking AskUserQuestion. It leads a
     Continuation of the asking Turn and wears UserMessage's avatar, name,
     time and body: each question is quoted above its answer, "Answered:
     <q>" alone or "<Header>: <q>" (or "Question n: <q>") in a set. A secret never shows.
     Copy only: an answer can't be edited or branched from. The ? pin and the
     Asked row focus it by `data-answer-for`. An async question's answer is
     Codex's follow-up message instead: it leads its own Turn, and its text and
     time are the answer's, read before the question records them. -->

<script lang="ts">
	import type { ToolMessage, UserMessage } from "../../types.js";
	import { askedQuestions, questionOutcome } from "../../utils/question-outcome.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { copyToClipboard } from "../../utils/clipboard.js";
	import { onDestroy } from "svelte";
	import MessageTime from "./MessageTime.svelte";
	import UserAvatar from "../ui/UserAvatar.svelte";
	import Button from "../ui/Button.svelte";
	import AvatarPicker from "../overlays/AvatarPicker.svelte";

	let { tool, followUp }: { tool: ToolMessage; followUp?: UserMessage } = $props();

	const HIDDEN = "Secret answer hidden";

	const items = $derived.by((): { quotes: string[]; text: string; dim: boolean }[] => {
		const questions = askedQuestions(tool.input) ?? [];
		const quote = (index: number) => {
			const question = questions[index]?.question ?? "";
			if (questions.length <= 1) return `Answered: ${question}`;
			return `${questions[index]?.header || `Question ${index + 1}`}: ${question}`;
		};
		const outcome = questionOutcome(followUp ? { ...tool, status: "completed", result: followUp.text } : tool);
		if ("answers" in outcome)
			return outcome.answers.map(({ index, values }) => {
				const text = questions[index]?.isSecret ? HIDDEN : values.join(", ") || "Not answered";
				return { quotes: [quote(index)], text, dim: text !== values.join(", ") };
			});
		const secret = questions.some((question) => question.isSecret);
		return [{
			quotes: questions.length ? questions.map((_, index) => quote(index)) : ["Answered"],
			text: secret ? HIDDEN : "raw" in outcome ? outcome.raw : "",
			dim: secret,
		}];
	});

	let copied = $state(false);
	let copiedTimer: ReturnType<typeof setTimeout> | undefined;
	async function copy(): Promise<void> {
		const text = items.map((item) => [...item.quotes, item.text].join("\n")).join("\n\n");
		if (!await copyToClipboard(text)) return;
		copied = true;
		clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => { copied = false; }, 3000);
	}
	onDestroy(() => clearTimeout(copiedTimer));
</script>

<div class="msg-answer group relative mx-auto mb-[26px] grid max-w-[820px] grid-cols-[20px_minmax(0,1fr)] gap-x-[8px] px-[14px] outline-none md:grid-cols-[28px_minmax(0,1fr)] md:gap-x-[14px] md:px-[32px]" data-answer-for={tool.uuid} data-message-id={followUp?.messageId} tabindex="-1">
	<AvatarPicker>
		{#snippet trigger({ props })}<Button {...props} variant="ghost" hoverFill="none" size="content" touchTarget ariaLabel="Change your avatar" class="self-start h-[28px] rounded-full"><UserAvatar size={sessionViewState.compact ? 20 : 28} /></Button>{/snippet}
	</AvatarPicker>
	<div class="min-w-0 max-md:contents">
		<div class="mb-[2px] flex min-h-[28px] flex-wrap content-center items-baseline gap-x-[8px]">
			<span class="text-[13.5px] font-semibold">You</span>
			<MessageTime createdAt={followUp ? followUp.createdAt : tool.endedAt ?? tool.createdAt} />
		</div>
		<div class="flex flex-col gap-[10px] max-md:col-span-2">
			{#each items as item, index (index)}
				<div data-testid="answer-item">
					{#each item.quotes as quote (quote)}
						<div data-testid="answer-quote" class="mb-[4px] border-l-2 border-warning pl-[8px] text-[12px] text-text-muted">{quote}</div>
					{/each}
					<div data-testid="answer-text" class={["break-words whitespace-pre-wrap text-[15px] leading-[1.65]", item.dim ? "text-text-muted" : "text-text"]}>{item.text}</div>
				</div>
			{/each}
		</div>
	</div>
	<div class="absolute top-full right-[8px] flex gap-[2px] contain-layout opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100 md:right-[26px]">
		<Button variant="ghost" size="content" tone="dimmer" iconOnly icon={copied ? "check" : "copy"} iconSize={14} touchTarget class="size-[26px]" title={copied ? "Copied!" : "Copy message"} ariaLabel={copied ? "Copied!" : "Copy message"} onclick={copy} />
	</div>
</div>
