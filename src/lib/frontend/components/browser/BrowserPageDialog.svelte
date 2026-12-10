<!-- The page's dialog, pinned over the top of the page (V25). While the agent drives, it answers and you can take control (V26).
     Its parent sets `--agent`. -->
<script lang="ts">
	import type { PageDialog } from "../../../contracts/browser.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import TextInput from "../ui/TextInput.svelte";

	const {
		dialog,
		host,
		agentDrives,
		agentLabel,
		agentLogo,
		onanswer,
		ontakecontrol,
	}: {
		dialog: PageDialog;
		host: string;
		agentDrives: boolean;
		agentLabel: string;
		agentLogo: string;
		onanswer: (answer: { accept: boolean; promptText?: string; signIn?: { username: string; password: string } }) => void;
		ontakecontrol: () => void;
	} = $props();

	// svelte-ignore state_referenced_locally -- each dialog mounts afresh, keyed by its id
	let promptText = $state(dialog.defaultValue ?? "");
	let username = $state("");
	let password = $state("");

	const message = $derived(dialog.message || (dialog.kind === "beforeunload" ? "Leave site? Changes you made may not be saved." : ""));
	const acceptLabel = $derived(dialog.kind === "beforeunload" ? "Leave" : dialog.kind === "httpAuth" ? "Sign in" : "OK");

	function submit(event: SubmitEvent) {
		event.preventDefault();
		if (agentDrives) return;
		onanswer(dialog.kind === "prompt" ? { accept: true, promptText } : dialog.kind === "httpAuth" ? { accept: true, signIn: { username, password } } : { accept: true });
	}

	function cancel() {
		if (!agentDrives) onanswer({ accept: false });
	}

	const stop = (event: Event) => event.stopPropagation();

	// A press on the dialog's text leaves your answer focused, so Enter still answers.
	function pressed(event: MouseEvent) {
		event.stopPropagation();
		if (!(event.target instanceof Element && event.target.closest("input, button"))) event.preventDefault();
	}

	// Your answer takes focus from the page's keyboard input, so Enter and Escape answer here rather than reaching the page.
	// Svelte's autofocus won't take focus another element holds.
	function takeFocus(node: HTMLElement) {
		if (!agentDrives) node.querySelector<HTMLElement>("input, [type=submit]")?.focus();
	}
</script>

<!-- Presses here answer the dialog rather than reaching the page under it. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div {@attach takeFocus} role="alertdialog" aria-label="{host} says" tabindex="-1" data-testid="browser-dialog" data-kind={dialog.kind} class="absolute inset-x-[8px] top-[8px] z-[var(--z-popover)] mx-auto max-w-[560px] rounded-[10px] bg-popover-bg p-[12px] shadow-[0_0_0_1px_var(--color-border),0_10px_28px_rgb(0_0_0/0.14)]" onpointerdown={stop} onmousedown={pressed} onmousemove={stop} onmouseup={stop} onwheel={stop} oncontextmenu={stop} onkeydown={(event) => {
		event.stopPropagation();
		if (event.key === "Escape") cancel();
	}}>
	<form onsubmit={submit}>
		<div data-testid="browser-dialog-from" class="flex items-center gap-[6px] font-mono text-[11.5px] text-text-dimmer"><Icon name="globe" size={12} />{host} says</div>
		{#if message}<p class="m-0 mt-[4px] text-[15px] break-words text-text">{message}</p>{/if}
		{#if dialog.kind === "prompt"}
			<TextInput bind:value={promptText} data-testid="browser-dialog-input" aria-label="Answer" disabled={agentDrives} class="mt-[10px] w-full {agentDrives ? 'opacity-45' : ''}" />
		{:else if dialog.kind === "httpAuth"}
			<TextInput bind:value={username} data-testid="browser-dialog-username" aria-label="Username" placeholder="Username" autocomplete="username" autocapitalize="off" spellcheck="false" disabled={agentDrives} class="mt-[10px] w-full {agentDrives ? 'opacity-45' : ''}" />
			<TextInput bind:value={password} type="password" data-testid="browser-dialog-password" aria-label="Password" placeholder="Password" autocomplete="current-password" disabled={agentDrives} class="mt-[8px] w-full {agentDrives ? 'opacity-45' : ''}" />
		{/if}
		{#if agentDrives}
			<div role="status" data-testid="browser-dialog-agent" class="mt-[12px] flex items-center gap-[8px] rounded-[12px] bg-(--agent)/12 py-[8px] pr-[8px] pl-[10px] text-[13.5px] text-text">
				<span class="flex text-(--agent)"><Icon name={agentLogo} size={14} /></span>
				{agentLabel} is answering…
				<Button variant="primary" size="content" icon="hand" iconSize={14} data-testid="browser-dialog-take-control" class="ml-auto h-[32px] gap-[6px] rounded-[9px] px-[12px] text-[13.5px] font-medium" onclick={ontakecontrol}>Take control</Button>
			</div>
		{/if}
		<div class="mt-[12px] flex justify-end gap-[8px] {agentDrives ? 'opacity-45' : ''}">
			{#if dialog.kind !== "alert"}
				<Button variant="chip" size="content" data-testid="browser-dialog-cancel" disabled={agentDrives} disabledStyle="none" class="h-[40px] rounded-[10px] px-[16px] text-[14px] font-medium" onclick={cancel}>Cancel</Button>
			{/if}
			<Button variant="primary" size="content" type="submit" data-testid="browser-dialog-ok" disabled={agentDrives} disabledStyle="none" class="h-[40px] rounded-[10px] px-[16px] text-[14px] font-medium">{acceptLabel}</Button>
		</div>
	</form>
</div>
