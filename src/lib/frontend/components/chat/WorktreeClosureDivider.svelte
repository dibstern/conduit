<!--
  WorktreeClosureDivider — the transcript's record of a session's worktree:
  "Worktree closed · moved to main folder" where it was gone and the session
  continued in the main folder, and "Now in new worktree · <branch>" where a New
  worktree moved it on. The latest closure also carries the live New worktree:
  its button, "New worktree after this turn" with Stop and switch while a turn
  holds it, "Creating worktree…", or why it failed with Try again. A failure,
  or any of it on a phone, drops to its own centred line so the caption doesn't
  truncate it.
-->
<script lang="ts">
	import type {
		NewWorktree,
		WorktreeMarker,
	} from "../../../contracts/session-workspace.js";
	import { getAvailableInstances } from "../../stores/discovery.svelte.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import { createFrontendLogger } from "../../utils/logger.js";
	import TextButton from "../ui/TextButton.svelte";
	import TranscriptDivider from "../ui/TranscriptDivider.svelte";

	const log = createFrontendLogger("worktree-closure");

	let {
		marker,
		newWorktree,
		sessionId,
		accountId,
	}: {
		marker: WorktreeMarker;
		/** The session's live New worktree, given to its latest closure only. */
		newWorktree?: NewWorktree | undefined;
		sessionId: string;
		accountId: string | null | undefined;
	} = $props();

	// New worktree moves the session into a worktree, so its provider needs both.
	const supported = $derived.by(() => {
		const capabilities = getAvailableInstances().find((candidate) => candidate.id === accountId)?.capabilities;
		return capabilities?.supportsWorktree === true && capabilities.supportsNewWorktree === true;
	});
	const reason = $derived.by(() => {
		const failure = newWorktree?.reason;
		if (failure?.kind === "branch-in-use") return `${failure.branch} is checked out at ${failure.path}`;
		if (failure?.kind === "git-failed") return failure.message;
		return "Conduit restarted";
	});
	const showsState = $derived(
		newWorktree !== undefined && (newWorktree.state !== "open" || supported),
	);
	// A failure's reason can be any length; the caption would truncate its Try again.
	const ownLine = $derived(sessionViewState.compact || newWorktree?.state === "failed");

	// Nothing about New worktree toasts: a failed send leaves the button to press again.
	function request(): void {
		rpc("RequestNewWorktree", { sessionId }).catch((error) => log.warn("New worktree request failed:", error));
	}

	// A plain Stop: the server starts the waiting New worktree once the turn has stopped.
	function stopAndSwitch(): void {
		rpc("CancelSession", { sessionId, commandId: crypto.randomUUID() }).catch((error) =>
			log.warn("Stop and switch failed:", error),
		);
	}
</script>

{#snippet state()}
	{#if newWorktree?.state === "pending"}
		New worktree after this turn&nbsp;· <TextButton tone="secondary" underline="always" onclick={stopAndSwitch}>Stop and switch</TextButton>
	{:else if newWorktree?.state === "creating"}
		Creating worktree…
	{:else if newWorktree?.state === "failed"}
		Couldn't create worktree: {reason}{#if supported}&nbsp;· <TextButton tone="secondary" underline="always" data-testid="transcript-divider-new-worktree" onclick={request}>Try again</TextButton>{/if}
	{:else}
		<TextButton tone="secondary" underline="always" data-testid="transcript-divider-new-worktree" onclick={request}>New worktree</TextButton>
	{/if}
{/snippet}

{#if marker.kind === "new-worktree"}
	<TranscriptDivider data-testid="transcript-divider" data-new-worktree="true" class="max-w-[760px] mx-auto px-5">
		Now in new worktree · <b>{marker.branch}</b>
	</TranscriptDivider>
{:else}
	<TranscriptDivider data-testid="transcript-divider" data-closure="true" class="max-w-[760px] mx-auto px-5">
		Worktree closed · moved to main folder{#if showsState && !ownLine}&nbsp;· {@render state()}{/if}
	</TranscriptDivider>
	{#if showsState && ownLine}
		<div data-testid="transcript-divider-state" class="-mt-[10px] mb-[12px] max-w-[760px] mx-auto px-5 text-center break-words font-mono text-[10.5px] text-text-muted">{@render state()}</div>
	{/if}
{/if}
