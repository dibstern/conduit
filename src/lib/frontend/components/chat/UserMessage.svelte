<!-- User transcript row. Preserves .msg-user class.
     Recognised `/skill` and `$builtin` tokens render as the same pill the composer showed while
     typing; recognition is live (from the current command list), so the pill is
     derived at render rather than snapshotted at send. Typo near-misses that the
     composer underlined stay plain here — the message is already sent.
     The header carries the send time, rendered from the message's own
     `createdAt` — conduit's timestamps come from the event store, never from
     text a hook prepended to the message body. A queued send never renders
     here: it waits in the pending-input tray until the adapter places it. A
     steered message carries a "Steered" chip: it joined a running turn.
     Copy and Edit sit under the message, shown on hover or focus and always on
     touch. Edit hands the message to the composer, which resends the new text as
     a sibling branch (82tn.51); the message where the conversation branched
     carries the branch switcher. -->

<script lang="ts">
	import { selection } from "../../stores/selection.svelte.js";
	import { SvelteSet } from "svelte/reactivity";
	import type { UserMessage } from "../../types.js";
	import AttachmentImage from "./AttachmentImage.svelte";
	import { imageSource } from "../../transport/environment-resources.js";
	import { openMediaViewer } from "../../stores/ui.svelte.js";
	import {
		discoveryState,
		getModelDisplayName,
	} from "../../stores/discovery.svelte.js";
	import { extractDisplayText, formatFileSize } from "../../utils/format.js";
	import { tokenizeSkills } from "../../../skill-recognition.js";
	import Badge from "../ui/Badge.svelte";
	import TextButton from "../ui/TextButton.svelte";
	import FileAttachmentChip from "../ui/FileAttachmentChip.svelte";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import MessageTime from "./MessageTime.svelte";
	import UserAvatar from "../ui/UserAvatar.svelte";
	import Button from "../ui/Button.svelte";
	import AvatarPicker from "../overlays/AvatarPicker.svelte";
	import BranchSwitcher from "./BranchSwitcher.svelte";
	import Icon from "../ui/Icon.svelte";
	import type { HeadFork } from "../../stores/head-moves.svelte.js";
	import { messageMove, startMessageMove } from "../../stores/message-move.svelte.js";
	import { copyToClipboard } from "../../utils/clipboard.js";
	import { onDestroy } from "svelte";

	let {
		message,
		project,
		onDismissCutOff,
		sessionId,
		fork,
	}: {
		message: UserMessage;
		project?: string | undefined;
		/** Present where the conversation's Head can move: edit and branch switch need it. */
		sessionId?: string | undefined;
		/** Present when the conversation branched at this message. */
		fork?: HeadFork | undefined;
		/** Present while a usage limit has left this message unanswered; the
		 *  cut-off tag under the card calls it from its Dismiss link. */
		onDismissCutOff?: (() => void) | undefined;
	} = $props();

	const commandNames = $derived(
		new Set(discoveryState.commands.map((c) => c.name)),
	);
	// The composer sends a `$builtin` as the `/builtin` providers expect; show it
	// as typed.
	const builtinNames = $derived(
		new Set(discoveryState.commands.filter((c) => c.builtin).map((c) => c.name)),
	);
	const segments = $derived(
		tokenizeSkills(extractDisplayText(message.text), commandNames),
	);
	const failedImages = new SvelteSet<string>();
	// A compact strip: past four images, the first three and a "+N" that shows the rest.
	let showAllImages = $state(false);
	const images = $derived(message.attachments?.filter(({ mime }) => mime.startsWith("image/")) ?? []);
	const shownImages = $derived(showAllImages || images.length <= 4 ? images : images.slice(0, 3));
	const files = $derived(message.attachments?.filter(({ mime }) => !mime.startsWith("image/")) ?? []);

	const editing = $derived(
		sessionId !== undefined && messageMove.current?.kind === "edit" &&
		messageMove.current.sessionId === sessionId && messageMove.current.messageId === message.messageId,
	);

	let copied = $state(false);
	let copiedTimer: ReturnType<typeof setTimeout> | undefined;
	async function copy(): Promise<void> {
		if (!await copyToClipboard(extractDisplayText(message.text))) return;
		copied = true;
		clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => { copied = false; }, 3000);
	}
	onDestroy(() => clearTimeout(copiedTimer));
</script>

<div class="msg-user group relative mx-auto mb-[26px] grid max-w-[820px] grid-cols-[20px_minmax(0,1fr)] gap-x-[8px] px-[14px] md:grid-cols-[28px_minmax(0,1fr)] md:gap-x-[14px] md:px-[32px]" data-uuid={message.uuid} data-message-id={message.messageId}>
	<AvatarPicker>
		{#snippet trigger({ props })}<Button {...props} variant="ghost" hoverFill="none" size="content" touchTarget ariaLabel="Change your avatar" class="self-start h-[28px] rounded-full"><UserAvatar size={sessionViewState.compact ? 20 : 28} /></Button>{/snippet}
	</AvatarPicker>
	<div class="min-w-0 max-md:contents">
		<!-- Mixed fonts and sizes: share a baseline, with the line centred on the avatar. -->
		<div data-testid="user-message-header" class="mb-[2px] flex min-h-[28px] flex-wrap content-center items-baseline gap-x-[8px] gap-y-[4px]">
			<span class="text-[13.5px] font-semibold">You</span>
			<MessageTime createdAt={message.createdAt} />
			{#if message.steered}
				<Badge variant="chip" size="label" shape="pill" data-testid="user-message-steered" title="Joined the turn that was already running">Steered</Badge>
			{/if}
			{#if message.modelExecution?.drifted === true && message.modelExecution.requestedModel && message.modelExecution.expectedModel && message.modelExecution.actualModel}
				<Badge variant="chip" size="label" shape="pill" wrap data-testid="turn-model-drift">
					Ran {getModelDisplayName(message.modelExecution.actualModel)}, not {getModelDisplayName(message.modelExecution.requestedModel)}
				</Badge>
			{/if}
			{#if onDismissCutOff}
				<Badge variant="chip" size="label" shape="pill" data-testid="cut-off-tag">
					{sessionViewState.compact ? "Cut off" : "Cut off by usage limit"} · <TextButton tone="inherit" underline="always" touchTarget data-testid="cut-off-dismiss" onclick={onDismissCutOff}>Dismiss</TextButton>
				</Badge>
			{/if}
			{#if fork && sessionId}<BranchSwitcher {fork} {sessionId} />{/if}
		</div>
		{#if message.text}
			<div class={["break-words whitespace-pre-wrap text-[15px] leading-[1.65] max-md:col-span-2", editing ? "border-l-2 border-accent pl-[10px] text-text-muted" : "text-text"]}>
				{#each segments as seg (seg.key)}{#if seg.kind === "skill"}<span class="skill-pill">{builtinNames.has(seg.text.slice(1)) ? `$${seg.text.slice(1)}` : seg.text}</span>{:else}{seg.text}{/if}{/each}
			</div>
		{/if}
		{#if message.attachments?.length}
			<div data-testid="user-message-attachments" class="mt-[8px] flex min-w-0 flex-wrap items-start gap-[8px] max-md:col-span-2">
				{#each shownImages as attachment (attachment.id)}
					{@const image = attachment.source.attachmentHash !== undefined ? imageSource(project ?? selection.scope?.project ?? "",attachment.source.attachmentHash) : {src:attachment.source.url}}
					<AttachmentImage {...image}>{#snippet children(url)}
					{#if failedImages.has(url)}
						<FileAttachmentChip testid="user-message-image-unavailable" name={attachment.name} detail="image unavailable" />
					{:else}
						<Button variant="ghost" hoverFill="none" size="content" ariaLabel={`View image ${attachment.name}`} class="rounded-[10px] cursor-zoom-in" onclick={(event) => openMediaViewer({ kind: "image", ...image }, event.currentTarget)}>
							<img src={url} alt={attachment.name} class="size-[48px] rounded-[10px] bg-bg-raised object-cover" onerror={() => failedImages.add(url)} />
						</Button>
					{/if}
					{/snippet}</AttachmentImage>
				{/each}
				{#if shownImages.length < images.length}
					<Button variant="ghost" size="content" ariaLabel={`Show ${images.length - shownImages.length} more images`} class="size-[48px] rounded-[10px] bg-bg-raised text-[13px] font-semibold text-text-muted" onclick={() => { showAllImages = true; }}>+{images.length - shownImages.length}</Button>
				{/if}
				{#each files as attachment (attachment.id)}
					<FileAttachmentChip testid="user-message-file" name={attachment.name} detail={attachment.size === undefined ? attachment.mime : `${attachment.mime} · ${formatFileSize(attachment.size)}`} />
				{/each}
			</div>
		{/if}
		{#if editing}
			<div data-testid="user-message-editing" class="mt-[6px] inline-flex items-center gap-[5px] text-[12px] font-medium text-accent max-md:col-span-2"><Icon name="pencil" size={11} />Editing below</div>
		{/if}
	</div>
	<!-- In the bottom margin, so the row never moves the transcript when it appears.
	     Layout containment keeps the 44px phone targets, which hang 9px past the
	     margin, out of the scroll height: under the last message they would add 9px
	     to its gap above the composer. -->
	{#if message.text}
		<div data-testid="user-message-actions" class="absolute top-full right-[8px] flex gap-[2px] contain-layout opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100 md:right-[26px]">
			<Button variant="ghost" size="content" tone="dimmer" iconOnly icon={copied ? "check" : "copy"} iconSize={14} touchTarget class="size-[26px]" title={copied ? "Copied!" : "Copy message"} ariaLabel={copied ? "Copied!" : "Copy message"} onclick={copy} />
			{#if sessionId && message.messageId && !editing}
				{@const messageId = message.messageId}
				<Button variant="ghost" size="content" tone="dimmer" iconOnly icon="pencil" iconSize={14} touchTarget class="size-[26px]" title="Edit message" ariaLabel="Edit message" onclick={() => startMessageMove(sessionId, { messageId, createdAt: message.createdAt }, extractDisplayText(message.text))} />
			{/if}
		</div>
	{/if}
</div>
