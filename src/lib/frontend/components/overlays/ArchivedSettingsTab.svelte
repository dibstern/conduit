<script lang="ts">
	import { onMount } from "svelte";
	import { selection } from "../../stores/selection.svelte.js";
	import { EnvironmentSearch } from "../../stores/environment-search.svelte.js";
	import { sessionRef, machineFor } from "../../stores/environment-session.svelte.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import type { SessionInfo } from "../../types.js";
	import { formatTimeAgo } from "../../utils/format.js";
	import { serverNow } from "../../stores/clock.svelte.js";
	import { sessionCommandActions } from "../session/session-commands.js";
	import { getProjectLabel } from "../session/session-list-project.js";
	import Button from "../ui/Button.svelte";

	type ListRpc = typeof rpc<"ListArchivedSessions">;
	let { load = rpc, onClose }: { load?: ListRpc; onClose?: (() => void) | undefined } = $props();
	const archive = new EnvironmentSearch();
	const sessions = $derived(archive.hits);
	const loading = $derived(archive.loading);
	const hasMore = $derived(archive.hasMore);
	const error = $derived(archive.failures.length > 0);
	const unavailable = $derived(archive.groups.flatMap((group) => group.unavailable));

	function label(session: SessionInfo) {
		const ref = sessionRef(session.projectSlug);
		if (!ref) return getProjectLabel(session) || session.projectSlug;
		const machine = machineFor(ref);
		return `${machine?.profile.name} · ${machine?.projects.find((p) => p.slug === ref.id)?.title || ref.id}`;
	}
	let pending = $state<string[]>([]);

	const groups = $derived.by(() => {
		const byProject = new Map<string, { slug: string; label: string; rows: SessionInfo[] }>();
		for (const session of sessions) {
			const slug = session.projectSlug ?? "";
			const group = byProject.get(slug);
			if (group) group.rows.push(session);
			else byProject.set(slug, { slug, label: label(session), rows: [session] });
		}
		return [...byProject.values()];
	});

	onMount(() => {
		void archive.start({ kind: "archive", load });
		return () => archive.clear();
	});

	async function act(session: SessionInfo, action: "unarchive" | "delete", origin: EventTarget | null): Promise<void> {
		pending = [...pending, session.id];
		try {
			const succeeded = action === "unarchive"
				? await sessionCommandActions.archive(session, false)
				: await sessionCommandActions.remove(session, () => origin instanceof HTMLElement ? origin : null);
			if (succeeded) archive.remove(session.id);
		} finally {
			pending = pending.filter((id) => id !== session.id);
		}
	}

	function choose(session: SessionInfo): void {
		onClose?.();
		selection.open(session.id);
	}
</script>

<section aria-label="Archived sessions" class="min-w-0">
	<h3 class="text-[14px] font-semibold text-text">Archived sessions</h3>
	{#each archive.failures as source (source)}
		<p role="alert" class="mt-3 text-error">{source.label} · {source.failure}</p>
		<Button variant="secondary" size="sm" class="mt-2" disabled={source.loading || !source.available} onclick={() => void source.fetch()}>Retry</Button>
	{/each}
	{#if unavailable.length > 0}
		<p role="status" class="mt-3 text-text-dimmer">Some projects are unavailable. Their archived sessions could not be loaded.</p>
	{/if}
	{#each groups as group (group.slug)}
		<div data-testid="archived-project-group" data-project-slug={group.slug} class="mt-4">
			<h4 class="mb-1 text-[11px] font-semibold text-text-dimmer">{group.label}</h4>
			{#each group.rows as session (session.id)}
				{@const ref=sessionRef(session.id)}
				{@const disabled=pending.includes(session.id)||!!ref&&!machineFor(ref)?.rights?.interactive}
				<div data-testid="archived-session-row" data-session-id={session.id} class="flex items-center gap-2 border-b border-border-subtle py-3">
					<div class="min-w-0 flex-1">
						<Button variant="ghost" size="content" layout="flow" tone="inherit" class="block max-w-full truncate text-left text-[12px] font-medium text-text" onclick={() => choose(session)}>{session.title || "New Session"}</Button>
						<p class="mt-1 text-[11px] text-text-dimmer">Archived {formatTimeAgo(session.archivedAt ?? undefined, new Date(serverNow()))} · Last active {formatTimeAgo(session.updatedAt, new Date(serverNow()))}</p>
					</div>
					<Button variant="secondary" size="sm" data-testid="archived-unarchive" {disabled} onclick={(event) => void act(session, "unarchive", event.currentTarget)}>Unarchive</Button>
					<Button variant="ghost" size="sm" tone="error" data-testid="archived-delete" {disabled} onclick={(event) => void act(session, "delete", event.currentTarget)}>Delete</Button>
				</div>
			{/each}
		</div>
	{/each}
	{#if loading}
		<p role="status" class="py-6 text-text-dimmer">Loading archived sessions…</p>
	{:else if !error && unavailable.length === 0 && sessions.length === 0}
		<div data-testid="archived-empty" class="py-8 text-center">
			<p class="text-[12px] font-medium text-text">No archived sessions</p>
			<p class="mt-1 text-text-dimmer">Archived sessions will appear here.</p>
		</div>
	{/if}
	{#if hasMore}
		<Button variant="secondary" size="sm" data-testid="archived-show-more" class="mt-4" disabled={loading} onclick={() => void archive.next()}>Show more</Button>
	{/if}
</section>
