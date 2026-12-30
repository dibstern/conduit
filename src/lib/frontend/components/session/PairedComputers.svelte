<!-- One quiet line per paired computer above the session list: its connection, and
     what can be started there. Its sessions sit in the list like any other. -->
<script lang="ts">
	import { computerName, scopedId } from "../../stores/environment-session.svelte.js";
	import { machinesInScope } from "../../stores/remote-sessions.svelte.js";
	import { getDraftHref, navigate } from "../../stores/router.svelte.js";
	import { selection } from "../../stores/selection.svelte.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";

	let { canStart }: {
		/** Search and select mode leave only the lines that report a problem. */
		canStart: boolean;
	} = $props();

	let opened = $state<Record<string, boolean>>({});
	const lines = $derived(machinesInScope().map((machine) => ({
		machine,
		online: machine.phase === "Online",
		status: machine.drain ? "Draining" : machine.phase,
		startable: machine.phase === "Online" && canStart && machine.rights?.interactive === true,
	})).filter(({ online, startable, machine }) => !online || startable || machine.drain));
</script>

{#if lines.length > 0}
	<div class="max-h-[40%] shrink-0 overflow-y-auto px-[6px] pt-1 font-sans" data-testid="paired-computers">
		{#each lines as { machine, online, status, startable } (machine)}
			{@const name = computerName(machine)}
			{#if !startable}
				<div role="status" class="flex min-h-[30px] items-center gap-2 px-[10px] text-xs text-text-dimmer">
					<Icon name={online ? "laptop" : "monitor-off"} size={13} class="shrink-0" />
					<span class="min-w-0 truncate">{name} · {status}</span>
					{#if !online && machine.rows.size > 0}<span class="shrink-0">Last known sessions</span>{/if}
				</div>
			{:else}
				{@const open = opened[machine.id] ?? false}
				<Button variant="ghost" size="content" layout="flow" tone="dimmer" hoverFill="none"
					class="flex min-h-[44px] w-full min-w-0 items-center gap-2 rounded-panel px-[10px] text-xs hover:text-text-secondary md:min-h-[30px]"
					aria-expanded={open} onclick={() => { opened[machine.id] = !open; }}>
					<Icon name="laptop" size={13} class="shrink-0" />
					<span class="min-w-0 truncate">{name} · {status}</span>
					{#if machine.drafts.length > 0}
						<span class="shrink-0">· {machine.drafts.length} {machine.drafts.length === 1 ? "draft" : "drafts"}</span>
					{/if}
					<Icon name={open ? "chevron-down" : "chevron-right"} size={12} class="ml-auto shrink-0" />
				</Button>
				{#if open}
					{#each machine.projects as project (project.slug)}
						<Button variant="ghost" size="content" class="min-h-[44px] w-full px-[10px] md:min-h-[30px]" tone="accent"
							ariaLabel={`New session on ${project.slug}`}
							onclick={() => selection.openDraft(scopedId(machine.profile, project.slug))}>
							<span class="w-full truncate text-left text-xs">+ New session · {project.title}</span>
						</Button>
					{/each}
					{#each machine.drafts as draft (draft.draftId)}
						<Button variant="ghost" size="content" class="min-h-[44px] w-full px-[10px] md:min-h-[30px]"
							onclick={() => navigate(getDraftHref(scopedId(machine.profile, draft.draftId), scopedId(machine.profile, draft.projectSlug)))}>
							<span class="w-full truncate text-left text-xs">Draft · {draft.firstLine}</span>
						</Button>
					{/each}
				{/if}
			{/if}
		{/each}
	</div>
{/if}
