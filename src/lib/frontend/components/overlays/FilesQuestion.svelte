<!-- What to do with the files when the conversation goes back to before a message: a popover
     over the button that asked, a bottom sheet on phones. A rewind asks even when no files
     changed, as its confirmation. The caller names the answers, so each move can word its own.
     Back comes first, so focus starts on the answer that changes nothing. -->

<script lang="ts">
	import type { Snippet } from "svelte";
	import type { FileChange, FilesPlan } from "../../stores/head-moves.svelte.js";
	import type { FilesAnswer } from "../../stores/message-move.svelte.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import Popover from "../ui/Popover.svelte";

	let { files, answers, onanswer, trigger }: {
		/** Open while set. */
		files: FilesPlan | undefined;
		answers: { back: string; keep: string; restore: string };
		onanswer: (answer: FilesAnswer) => void;
		trigger: Snippet<[{ props: Record<string, unknown> }]>;
	} = $props();

	const uid = $props.id();
	const titleId = `${uid}-title`;
	const tag = { added: "success", modified: "warning", deleted: "error" } as const satisfies Record<FileChange["change"], string>;
	const answerClass = $derived(sessionViewState.compact ? "w-full min-h-[46px] rounded-full text-base" : "w-full rounded-lg py-1.5 px-4 text-[13px]");

	// Four rows show; the list fades at an edge with more beyond it.
	let atTop = $state(true);
	let atEnd = $state(true);
	function edges(list: HTMLElement): void {
		atTop = list.scrollTop <= 0;
		atEnd = list.scrollTop + list.clientHeight >= list.scrollHeight - 1;
	}
	const fade = $derived(`linear-gradient(to bottom, ${atTop ? "black" : "transparent"}, black 18px, black calc(100% - 18px), ${atEnd ? "black" : "transparent"})`);
</script>

<Popover open={files !== undefined} onopenchange={(open) => { if (!open) onanswer("back"); }} presentation="auto" labelledBy={titleId} side="top" align="end" class="w-[340px] max-w-[calc(100vw-24px)] p-[14px] max-md:w-full max-md:max-w-none" data-testid="files-question" {trigger}>
	{#if files}
		<h2 id={titleId} class="text-[14px] font-semibold text-text">
			{#if files.kind === "changed"}
				The agent changed {files.changes.length} {files.changes.length === 1 ? "file" : "files"} after this message
			{:else if files.kind === "none"}
				The agent changed no files after this message
			{:else}
				The files can't go back here
			{/if}
		</h2>
		{#if files.kind === "changed"}
			<ul aria-label="Files the agent changed" class="mt-[10px] max-h-[112px] overflow-y-auto" style:mask-image={fade} onscroll={(event) => edges(event.currentTarget)} {@attach edges}>
				{#each files.changes as { path, change } (path)}
					<li class="flex h-[28px] items-center gap-[8px]">
						<span class="min-w-0 flex-1 truncate font-mono text-[12px] text-text-secondary" title={path}>{path}</span>
						<Badge variant={tag[change]} size="label" shape="pill">{change}</Badge>
					</li>
				{/each}
			</ul>
		{:else if files.kind !== "none"}
			<p class="mt-[6px] text-[13px] text-text-secondary">{files.reason}</p>
		{/if}
		<div class="mt-[14px] flex flex-col gap-[8px]">
			<Button variant="secondary" tone="muted" size="content" class={answerClass} onclick={() => onanswer("back")}>{answers.back}</Button>
			{#if files.kind === "refused" && files.branch}
				<Button variant="secondary" size="content" class={answerClass} onclick={() => onanswer("branch")}>Branch into a worktree instead</Button>
			{/if}
			<Button variant={files.kind === "changed" ? "secondary" : "primary"} size="content" class={answerClass} onclick={() => onanswer("keep")}>{answers.keep}</Button>
			{#if files.kind === "changed"}
				<Button variant="primary" size="content" class={`${answerClass} font-medium`} onclick={() => onanswer("restore")}>{answers.restore}</Button>
			{/if}
		</div>
	{/if}
</Popover>
