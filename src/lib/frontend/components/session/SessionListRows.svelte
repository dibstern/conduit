<script lang="ts">
	import type { DraftListItem, SessionInfo } from "../../types.js";
	import { effectiveWorkingDirectory, workspacePlacement } from "../../../session/session-workspace.js";
	import { allowsTool, sessionRef } from "../../stores/environment-session.svelte.js";
	import { findProject } from "../../stores/project-state.svelte.js";
	import { sessionComputer } from "../../stores/remote-sessions.svelte.js";
	import type { SessionProjection } from "../../stores/session.svelte.js";
	import { isSessionSnoozed, isSessionWoken, sessionState } from "../../stores/session.svelte.js";
	import { selection } from "../../stores/selection.svelte.js";
	import { getCurrentRoute, getDraftHref, getSessionHref, navigate } from "../../stores/router.svelte.js";
	import { getBrowserClientId } from "../../stores/client-identity.js";
	import { handleDraftDiscarded } from "../../stores/composer-draft/runner.svelte.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import { toastFailure } from "../../transport/rpc-errors.js";
	import { touch } from "../../utils/attention.js";
	import { getSessionScope, setSessionStatusFilter, type SessionStatusFilter } from "../../stores/session-scope.js";
	import { setDraftsTrayOpen, setSessionGroupOpen, setSettledShelfOpen, setSnoozedShelfOpen, showToast, uiState } from "../../stores/ui.svelte.js";
	import { formatSnoozeTime } from "../../utils/format.js";
	import { toggleSessionRead } from "../../utils/session-read.js";
	import { openSnoozePicker } from "../../stores/snooze-picker.svelte.js";
	import { sessionCommandActions } from "./session-commands.js";
	import SessionItem from "./SessionItem.svelte";
	import DraftItem from "./DraftItem.svelte";
	import DraftPencil from "./DraftPencil.svelte";
	import { projectDisplayName, projectAccent } from "./session-list-project.js";
	import SessionPager from "./SessionPager.svelte";
	import Button from "../ui/Button.svelte";
	import TextButton from "../ui/TextButton.svelte";
	import Icon from "../ui/Icon.svelte";
	import SessionStatusGlyph from "../ui/SessionStatusGlyph.svelte";
	import SortableList from "../ui/SortableList.svelte";
	import ProjectSquare from "./ProjectSquare.svelte";
	import {
		projectTreeState,
		setProjectOrder,
		toggleProjectCollapsed,
		toggleProjectShowingAll,
		type ProjectTreeNode,
	} from "../../stores/project-tree.svelte.js";

	let { arrangement, fullArrangement, settledCount, drafts = [], tree, reorderable, isEmpty, emptyMessage, statusFilter, searching, filteredLength, groupsOpen, snoozedShelfOpen, settledShelfOpen, pagerPending, unavailableProjectLabels, selectMode, selectedSessionIds, menuOpenId, renamingSessionId, getProjectLabel, getProjectAccent, oncontextmenu, ontoggleselection, onrenamestart, onrenameend }: {
		arrangement: SessionProjection;
		fullArrangement: SessionProjection;
		settledCount: { count: number; exact: boolean };
		drafts?: readonly DraftListItem[];
		/** The project tree, when the list is grouped by project. */
		tree: ProjectTreeNode[] | null;
		/** The tree shows every project, so a drag can save the whole order. */
		reorderable: boolean;
		isEmpty: boolean;
		emptyMessage: string;
		statusFilter: SessionStatusFilter | null;
		searching: boolean;
		filteredLength: number;
		groupsOpen: typeof uiState.sessionGroupsOpen;
		snoozedShelfOpen: boolean;
		settledShelfOpen: boolean;
		pagerPending: boolean;
		unavailableProjectLabels: string[];
		selectMode: boolean;
		selectedSessionIds: Set<string>;
		menuOpenId: string | undefined;
		renamingSessionId: string | null;
		getProjectLabel: (session: SessionInfo) => string | undefined;
		getProjectAccent: (session: SessionInfo) => string;
		oncontextmenu: (session: SessionInfo, anchor: HTMLElement, trigger?: "touch") => void;
		ontoggleselection: (id: string) => void;
		onrenamestart: (id: string) => void;
		onrenameend: () => void;
	} = $props();
	/** Manual order drags projects by a handle column before each header. */
	const sortable = $derived(reorderable && projectTreeState.sort === "manual");
	let heldSessionId = $state<string | null>(null);
	let sentinelEl: HTMLElement | undefined = $state();
	// Until the user scrolls, paging is background fill (a list kept short by a
	// collapsed shelf pages to the end on load) and nobody is waiting for it.
	let scrolled = $state(false);
	const route = $derived(getCurrentRoute());

	function discardDraft(draft: DraftListItem) {
		handleDraftDiscarded({ draft: draft.draftId });
		void rpc("SyncInputDraft", { key: { draft: draft.draftId }, text: "", projectSlug: draft.projectSlug })
			.catch(toastFailure("Couldn't discard draft"));
	}

	let settledExpanded = $state(false);
	// "More" counts from the shelf's true total, not just the rows paged in so far.
	const settledMore = $derived(Math.max(settledCount.count - Math.min(arrangement.settled.length, 2), 0));
	let snoozedExpanded = $state(false);

	const scopedToComputer = $derived(sessionRef(getSessionScope() ?? "") !== undefined);

	function handleSwitchSession(session: SessionInfo) {
		const computer = sessionComputer(session.id);
		if (computer?.access === "offline") {
			showToast(`${computer.name} is offline`);
			return;
		}
		if (allowsTool(session.id, "interactive")) {
			touch(session, "sidebar-pick");
			if (session.projectSlug && isSessionWoken(session, sessionState.now)) {
				rpc("UnsnoozeSession", { sessionId: session.id, originId: getBrowserClientId() })
					.catch(toastFailure("Couldn't clear the wake"));
			}
		}
		if (session.id !== sessionState.currentId) selection.open(session.id);
	}
</script>

	{#snippet groupHeader(group: "pinned" | "running" | "idle" | "settled" | "snoozed", label: string, count: number, open: boolean, ontoggle: () => void, exact = true)}
		<TextButton
			tone="dimmer"
			class="session-group-label mt-[6px] flex w-full items-center gap-[10px] min-h-[30px] max-md:min-h-[44px] pointer-coarse:min-h-[44px] rounded-[8px] px-[10px] text-[12.5px] leading-[18px] font-medium font-sans"
			data-testid="{group}-shelf-toggle"
			aria-expanded={open}
			aria-controls="{group}-shelf-rows"
			onclick={() => { if (!searching) ontoggle(); }}
		>
			<span class="grid translate-y-[0.25px]"><SessionStatusGlyph pinned={group === "pinned"} settled={group === "settled"} snoozed={group === "snoozed"} attention={group === "running" ? "working" : "idle"} animate={false} /></span>
			<span class="flex items-baseline gap-[6px]"><span data-group-label>{label}</span>{" "}<span data-testid="session-group-count" class="font-mono text-[11px] font-normal">{count}{exact ? "" : "+"}</span></span>
			<span class="ml-auto"><Icon name={open ? "chevron-down" : "chevron-right"} size={12} /></span>
		</TextButton>
	{/snippet}

	<!-- Scrollable session list content -->
	<!-- The region scrolls and has no tabbable descendant, so it must be focusable or a
	     keyboard-only user cannot scroll it at all (axe scrollable-region-focusable);
	     Svelte's non-interactive-tabindex heuristic does not model that case.
	     Labelled by string rather than by the "Sessions" heading, which does not exist
	     in select mode and would leave the idref dangling. -->
	<!-- One row, rendered by every section. It is a snippet rather than a copy
	     per section because the row is about to grow: the shelves and the
	     per-row commands each land in their own ticket, and copies would mean one
	     edit each with any divergence between them invisible. -->
	{#snippet sessionRow(s: SessionInfo, underProject = false, inPinnedGroup = false)}
		{@const settled = s.pinnedAt == null && s.settledAt != null}
		{@const snoozed = !settled && s.pinnedAt == null && isSessionSnoozed(s, sessionState.now)}
		{@const primary = findProject(s.projectSlug)?.folders[0]}
		{@const workingDirectory = primary && effectiveWorkingDirectory(primary, workspacePlacement(s))}
		{@const computer = sessionComputer(s.id)}
		<SessionItem
			session={s}
			{computer}
			computerNamed={underProject || scopedToComputer}
			pinned={s.pinnedAt != null}
			{inPinnedGroup}
			{settled}
			{snoozed}
			snoozedUntilText={snoozed ? formatSnoozeTime(s.snoozedUntil ?? null, sessionState.now, "short") : undefined}
			now={sessionState.now}
			href={getSessionHref(s.id)}
			projectLabel={underProject ? undefined : getProjectLabel(s)}
			projectAccent={getProjectAccent(s)}
			branch={s.git?.branch || undefined}
			worktreePath={workingDirectory !== primary ? workingDirectory : undefined}
			active={s.id === sessionState.currentId}
			renaming={s.id === renamingSessionId}
			{selectMode}
			selected={selectedSessionIds.has(s.id)}
			heldSessionId={heldSessionId}
			menuOpen={menuOpenId === s.id}
			onholdchange={(id) => { heldSessionId = id; }}
			onswitchsession={() => handleSwitchSession(s)}
			{ontoggleselection}
			{...(allowsTool(s.id, "interactive") && {
				oncontextmenu,
				onsettle: (_id: string, next: boolean) => sessionCommandActions.settle(s, next),
				onmarkread: () => { void toggleSessionRead(s); },
				onpin: (_id: string, next: boolean) => { void sessionCommandActions.pin(s, next); },
				onsnooze: () => openSnoozePicker(s, "center"),
				onunsnooze: () => { void sessionCommandActions.unsnooze(s); },
				oncommitsnooze: () => sessionCommandActions.commitTomorrow(s),
			})}
			{...(!computer && { onrenamestart: () => onrenamestart(s.id) })}
			{onrenameend}
		/>
	{/snippet}

	<!-- A project's header: collapse toggle, then a new draft in that project. -->
	{#snippet projectHeader(node: ProjectTreeNode)}
		<div class="session-group-label group flex min-w-0 flex-1 items-center" data-testid="project-tree-header" data-project={node.slug}>
			<Button
				variant="ghost"
				size="content"
				layout="flow"
				tone="inherit"
				hoverFill="none"
				class="flex min-w-0 flex-1 items-center gap-[7px] min-h-[44px] md:min-h-[30px] {sortable ? 'pl-0' : 'pl-[11px]'} pr-[7px] rounded-panel text-left text-text-secondary hover:text-text font-sans"
				data-testid="project-tree-toggle"
				aria-expanded={!node.collapsed}
				aria-controls="project-tree-rows-{node.slug}"
				onclick={() => { if (!searching && statusFilter === null) toggleProjectCollapsed(node.slug); }}
			>
				<Icon name={node.collapsed ? "chevron-right" : "chevron-down"} size={12} class="shrink-0 text-text-dimmer" />
				<ProjectSquare label={node.title} accent={projectAccent(node.slug)} />
				<span class="truncate text-base font-medium" data-testid="project-tree-title">{node.title}</span>
				<span class="ml-auto pl-2 text-xs tabular-nums text-text-dimmer md:group-hover:hidden md:group-focus-within:hidden">{node.sessions.length}</span>
			</Button>
			<Button
				variant="ghost"
				size="content"
				tone="muted"
				hoverFill="alt"
				iconOnly
				icon="plus"
				iconSize={14}
				class="shrink-0 justify-center min-h-[44px] min-w-[44px] md:min-h-[24px] md:min-w-[24px] rounded-md md:hidden md:group-hover:inline-flex md:group-focus-within:inline-flex"
				title="New session in {node.title}"
				ariaLabel="New session in {node.title}"
				data-testid="project-tree-new-session"
				disabled={!node.available}
				onclick={() => selection.openDraft(node.slug)}
			/>
		</div>
	{/snippet}

	{#snippet projectRows(node: ProjectTreeNode)}
		<!-- In Manual sort the 24px handle replaces the header's 11px padding, so rows move by the difference. -->
		<div id="project-tree-rows-{node.slug}" class="{sortable ? 'pl-[56px]' : 'pl-[43px]'} pb-1" data-testid="project-tree-rows">
			{#each node.shown as s (s.id)}{@render sessionRow(s, true)}{/each}
			{#if node.empty && !node.collapsed}
				<div class="py-1 pl-[10px] text-xs text-text-dimmer font-sans" data-testid="project-tree-empty">No sessions</div>
			{/if}
			{#if node.more}
				<TextButton
					tone="dimmer"
					class="min-h-[44px] md:min-h-0 py-1 pl-[10px] text-xs font-sans"
					data-testid="project-tree-more"
					onclick={() => toggleProjectShowingAll(node.slug)}
				>{node.more === "more" ? "Show more" : "Show less"}</TextButton>
			{/if}
		</div>
	{/snippet}

	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div id="session-list-scroller" class="flex-1 overflow-y-auto px-[6px] pb-[8px]" role="region" aria-label="Sessions" tabindex="0" onscroll={(event) => { heldSessionId = null; scrolled = event.currentTarget.scrollTop > 0; }}>
		{#if drafts.length > 0}
			<!-- Boxed so unsent drafts never read as sessions; collapsed, the header previews the newest. -->
			<div class="mx-[2px] mt-[8px] mb-[2px] rounded-[12px] border border-border bg-bg-raised p-[3px] leading-[1.4]" data-testid="drafts-tray">
				<div class="flex items-center rounded-[9px] hover:bg-hover">
					<TextButton
						tone={uiState.draftsTrayOpen ? "inherit" : "muted"}
						class="flex min-w-0 flex-1 items-center gap-[6px] min-h-[44px] md:min-h-0 px-[8px] py-[6px] text-[12.5px] leading-[1.4] font-sans enabled:hover:opacity-100 {uiState.draftsTrayOpen ? 'font-semibold text-text' : 'font-medium enabled:hover:text-text-muted'}"
						data-testid="drafts-tray-toggle"
						aria-expanded={uiState.draftsTrayOpen}
						aria-controls="drafts-tray-rows"
						onclick={() => setDraftsTrayOpen(!uiState.draftsTrayOpen)}
					>
						<Icon name={uiState.draftsTrayOpen ? "chevron-down" : "chevron-right"} size={12} />
						<span class="flex text-text-dimmer"><DraftPencil size={12} /></span>
						<span>Drafts</span>
						<span class="font-mono text-mono-time text-text-dimmer">{drafts.length}</span>
						{#if !uiState.draftsTrayOpen}
							<span class="w-0 min-w-0 flex-1 truncate text-left font-normal text-text-dimmer">· {drafts[0]?.firstLine.trim() || "Untitled draft"}</span>
						{/if}
					</TextButton>
					{#if uiState.draftsTrayOpen}
						<TextButton tone="dimmer" class="shrink-0 min-h-[44px] md:min-h-0 px-[8px] py-[6px] text-[11.5px] leading-[1.4] font-medium font-sans enabled:hover:text-error" data-testid="drafts-tray-clear" onclick={() => drafts.forEach(discardDraft)}>Clear all</TextButton>
					{/if}
				</div>
				<div id="drafts-tray-rows" class={uiState.draftsTrayOpen ? "pb-px" : ""}>
					{#if uiState.draftsTrayOpen}
						{#each drafts as draft (draft.draftId)}
							<DraftItem {draft} href={getDraftHref(draft.draftId, draft.projectSlug)} projectLabel={projectDisplayName(draft.projectSlug)} projectAccent={projectAccent(draft.projectSlug)} now={sessionState.now} active={route.page === "chat" && route.draftId === draft.draftId} onopen={() => navigate(getDraftHref(draft.draftId, draft.projectSlug))} ondiscard={() => discardDraft(draft)} />
						{/each}
					{/if}
				</div>
			</div>
		{/if}
		{#if arrangement.pinned.length > 0}
			{@render groupHeader("pinned", "Pinned", fullArrangement.pinned.length, groupsOpen.pinned, () => setSessionGroupOpen("pinned", !uiState.sessionGroupsOpen.pinned))}
			<div id="pinned-shelf-rows">
				{#if groupsOpen.pinned}
					{#each arrangement.pinned as s (s.id)}{@render sessionRow(s, false, true)}{/each}
				{/if}
			</div>
		{/if}
		{#if isEmpty && drafts.length === 0 && !sessionState.settled}
			<!-- First load: session-shaped rows breathe in a top-to-bottom wave. -->
			<div class="flex flex-col gap-px pt-1" aria-hidden="true" data-testid="session-list-skeleton">
				{#each [[78, 52], [64, 40], [86, 58], [58, 34], [72, 48], [66, 55], [80, 38], [60, 46]] as [title, context], i}
					<div class="session-skeleton-row grid grid-cols-[20px_minmax(0,1fr)_auto] grid-rows-2 items-center gap-x-[9px] gap-y-[7px] rounded-panel px-2 py-[9px]" style:--i={i}>
						<div class="row-span-2 size-[14px] justify-self-center rounded-full bg-border-subtle"></div>
						<div class="h-[9px] rounded bg-border-subtle" style:width="{title}%"></div>
						<div class="row-span-2 h-[7px] w-[22px] rounded bg-border-subtle"></div>
						<div class="h-[7px] rounded bg-border-subtle opacity-70" style:width="{context}%"></div>
					</div>
				{/each}
			</div>
		{:else if isEmpty && drafts.length === 0 && !tree?.length}
			<div class="session-empty px-[10px] py-[14px] text-[12.5px] text-text-dimmer font-sans" data-testid={statusFilter !== null && (!searching || filteredLength > 0) ? "session-filter-empty" : undefined}>
				{emptyMessage}
				{#if statusFilter !== null && statusFilter !== "needs-you" && (!searching || filteredLength > 0)}
					<div class="mt-2"><Button variant="ghost" size="content" tone="accent" class="min-h-[44px] md:min-h-8 px-3" data-testid="session-filter-clear" onclick={() => setSessionStatusFilter(null)}>Clear filter</Button></div>
				{/if}
			</div>
		{:else}
			{#if tree && sortable}
				<SortableList
					variant="tree"
					items={tree}
					key={(node) => node.slug}
					label={(node) => node.title}
					ariaLabel="Projects"
					onreorder={(next) => setProjectOrder(next.map((node) => node.slug).filter((slug) => !sessionRef(slug)))}
					row={projectHeader}
					details={projectRows}
				/>
			{:else if tree}
				{#each tree as node (node.slug)}{@render projectHeader(node)}{@render projectRows(node)}{/each}
			{:else}
				{#each arrangement.sections as section (section.key)}
					{#if section.key === "running" || section.key === "idle"}
						{@const group = section.key}
						{@render groupHeader(group, section.label, fullArrangement.sections.find((section) => section.key === group)?.sessions.length ?? section.sessions.length, groupsOpen[group], () => setSessionGroupOpen(group, !uiState.sessionGroupsOpen[group]))}
						<div id="{group}-shelf-rows">
							{#if groupsOpen[group]}
								{#each section.sessions as s (s.id)}{@render sessionRow(s)}{/each}
							{/if}
						</div>
					{:else}
						<div class="session-group-label flex items-center gap-[6px] pt-[12px] pb-[4px] px-[10px] text-[12px] font-medium text-text-dimmer font-sans">
							<span>{section.label}</span>{" "}<span class="font-mono text-[11px] font-normal">{fullArrangement.sections.find((group) => group.key === section.key)?.sessions.length ?? section.sessions.length}</span>
						</div>
						{#each section.sessions as s (s.id)}
							{@render sessionRow(s)}
						{/each}
					{/if}
				{/each}
			{/if}
			{#if settledCount.count > 0}
				{@render groupHeader("settled", "Settled", settledCount.count, settledShelfOpen, () => { settledExpanded = false; setSettledShelfOpen(!uiState.settledShelfOpen); }, settledCount.exact)}
				<div id="settled-shelf-rows">
					{#if settledShelfOpen}
						{#each searching || selectMode || settledExpanded ? arrangement.settled : arrangement.settled.slice(0, 2) as s (s.id)}
							{@render sessionRow(s)}
						{/each}
						{#if !searching && !selectMode && !settledExpanded && settledMore > 0}
							<TextButton tone="dimmer" class="min-h-[44px] md:min-h-[30px] px-[34px] text-[12px]" data-testid="settled-shelf-more" onclick={() => { settledExpanded = true; }}>{settledMore} more</TextButton>
						{/if}
					{/if}
				</div>
			{/if}
			{#if arrangement.snoozed.length > 0}
				{@render groupHeader("snoozed", "Snoozed", fullArrangement.snoozed.length, snoozedShelfOpen, () => { snoozedExpanded = false; setSnoozedShelfOpen(!uiState.snoozedShelfOpen); })}
				<div id="snoozed-shelf-rows">
					{#if snoozedShelfOpen}
						{#each searching || selectMode || snoozedExpanded ? arrangement.snoozed : arrangement.snoozed.slice(0, 2) as s (s.id)}
							{@render sessionRow(s)}
						{/each}
						{#if !searching && !selectMode && !snoozedExpanded && fullArrangement.snoozed.length > 2}
							<TextButton tone="dimmer" class="min-h-[44px] md:min-h-[30px] px-[34px] text-[12px]" data-testid="snoozed-shelf-more" onclick={() => { snoozedExpanded = true; }}>{fullArrangement.snoozed.length - 2} more</TextButton>
						{/if}
					{/if}
				</div>
			{/if}
		{/if}

		{#if !isEmpty && statusFilter === "needs-you"}
			<div class="px-[10px] py-[14px] text-[12.5px] text-text-dimmer" data-testid="session-needs-you-end">That's everything waiting on you.</div>
		{/if}

		<!-- Paging sentinel. Inside the scroll region so the observer's root
		     intersection is the list's own viewport, and after the rows so it is
		     only reached at the bottom. -->
		<div id="session-list-sentinel" class="h-px" bind:this={sentinelEl}></div>
		<SessionPager {sentinelEl} hasMore={pagerPending} />

		{#if pagerPending && (searching || scrolled)}
			<div
				class="px-3.5 py-2 text-center text-xs text-text-dimmer font-sans"
				data-testid="session-list-loading-more"
			>
				<span class="inline-flex items-center gap-2"><span class="loading-dots" aria-hidden="true"><span></span><span></span><span></span></span>Loading</span>
			</div>
		{/if}

		<!-- Outside the isEmpty branch on purpose. A project that cannot be read
		     is most misleading when it leaves the list empty, which is exactly
		     when the empty message would otherwise claim there is nothing to
		     show. Naming the projects is safe where counting sessions is not:
		     the registry is a bounded set. -->
		{#if unavailableProjectLabels.length > 0}
			<div
				class="session-unavailable px-3.5 py-3 text-xs leading-snug text-text-dimmer font-sans"
				data-testid="session-list-unavailable"
			>
				Sessions missing from {unavailableProjectLabels.join(", ")}
			</div>
		{/if}
	</div>

<style>
	:global(.light-theme) [data-testid="drafts-tray"] {
		background: var(--color-bg-surface);
	}

	/* A wave down the list reads as rows arriving; staggered by --i per row. */
	.session-skeleton-row {
		animation: session-skeleton-wave 1.8s ease-in-out infinite;
		animation-delay: calc(var(--i) * 110ms);
	}
	@keyframes session-skeleton-wave {
		0%, 100% { opacity: 0.35; transform: translateX(0); }
		40% { opacity: 1; transform: translateX(2px); }
	}
	@media (prefers-reduced-motion: reduce) {
		.session-skeleton-row { animation: none; }
	}
</style>
