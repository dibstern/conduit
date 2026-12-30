<!-- Sidebar session list with scope and search, status grouping, and new session button. -->
<!-- Reads from sessionState store and renders SessionItem components. -->

<script lang="ts">
	import { tick, untrack } from "svelte";
	import type { SessionInfo } from "../../types.js";
	import {
		sessionState,
		projectSessionList,
		sessionMatchesStatus,
		isSessionSnoozed,
		setSearchQuery,
		DAEMON_SESSION_PAGE_SIZE,
	} from "../../stores/session.svelte.js";
	import { browsePage, currentSearchQuery, refreshListedSessions, sessionList } from "../../stores/session-list.svelte.js";
	import {
		getSessionGrouping,
		getSessionScope,
		getSessionScopeLabel,
		getSessionStatusFilter,
		setSessionScope,
	} from "../../stores/session-scope.js";
	import { selection } from "../../stores/selection.svelte.js";
	import { sidebarSearch } from "../../stores/environment-search.svelte.js";
	import SearchStatus from "./SearchStatus.svelte";
	import { scopedId, scopedRow, localId, sessionRef } from "../../stores/environment-session.svelte.js";
	import { getDraftHref, getSessionHref, navigate, routerState } from "../../stores/router.svelte.js";
	import { serverNow } from "../../stores/clock.svelte.js";
	import { projectState } from "../../stores/project.svelte.js";
	import { draftList } from "../../stores/draft-list.svelte.js";
	import { getBrowserClientId } from "../../stores/client-identity.js";
	import { toastFailure } from "../../transport/rpc-errors.js";
	import {
		dismissToast,
		showToast,
		uiState,
	} from "../../stores/ui.svelte.js";
	import { getSessionActionState } from "../../utils/swipe.js";
	import SessionContextMenu from "./SessionContextMenu.svelte";
	import { getSessionCommands, runSessionCommandShortcut, type SessionCommandHost } from "./session-commands.js";
	import SnoozeSheet from "./SnoozeSheet.svelte";
	import ShortcutSheet from "./ShortcutSheet.svelte";
	import Banners from "../overlays/Banners.svelte";
	import Icon from "../ui/Icon.svelte";
	import SessionListHeader from "./SessionListHeader.svelte";
	import SessionListFilters from "./SessionListFilters.svelte";
	import SessionListRows from "./SessionListRows.svelte";
	import Button from "../ui/Button.svelte";
	import { machines } from "../../transport/environments.svelte.js";
	import { sessionCommandActions } from "./session-commands.js";
	let expanded = $state<Record<string, boolean>>({});
	import SessionListBulkBar from "./SessionListBulkBar.svelte";
	import { runBulkChange, runBulkSnooze } from "./session-list-bulk-actions.js";
	import { deleteAsking } from "./background-tasks.svelte.js";
	import { confirmSessionDeletion } from "./session-deletion.js";
	import { getProjectAccent, getProjectLabel, projectDisplayName } from "./session-list-project.js";
	import { buildProjectTree } from "../../stores/project-tree.svelte.js";

	let { onaddproject }: { onaddproject?: (() => void) | undefined } = $props();

	let localSearchValue = $state(untrack(() => sessionState.searchQuery));
	let debounceTimer: ReturnType<typeof setTimeout> | undefined = $state(
		undefined,
	);

	// Context menu state
	let ctxMenuOpened = $state<SessionInfo | null>(null);
	// Render the row as it is now, not as it was when the menu opened: a restored
	// saved-shell row is replaced by the live one moments after a reload.
	const ctxMenuSession = $derived.by(() => {
		const opened = ctxMenuOpened;
		return opened && (sessionList.rows.find((row) => row.id === opened.id) ?? opened);
	});
	let ctxMenuAnchor = $state<HTMLElement | null>(null);
	let ctxMenuPresentation = $state<"menu" | "sheet">("menu");
	let snoozePlacement = $state<"center" | "sheet">("center");
	let snoozeSheetNow = $state(0);
	let shortcutSheetOpen = $state(false);
	let shortcutReturnFocus: HTMLElement | null = null;
	let focusedRowId = $state<string | null>(null);
	let focusedRowIndex = $state(0);

	// Rename state — set by context menu to trigger inline rename on a SessionItem
	let renamingSessionId = $state<string | null>(null);

	// Select mode includes both settle and the former cleanup/delete flow.
	// Two modes putting checkboxes on the same rows would be two ways to do one thing.
	const selectMode = $derived(uiState.selectMode);
	let selectedSessionIds = $state<Set<string>>(new Set());
	let bulkPending = $state(false);
	let bulkSnoozeOpen = $state(false);

	const filtered = $derived(sessionList.rows);
	let feedStale = $state(false);
	$effect(() => {
		const staleSince = sessionList.staleSince;
		feedStale = false;
		if (staleSince === null) return;
		const remaining = Math.max(0, staleSince + 3_000 - Date.now());
		const timer = setTimeout(() => { feedStale = true; }, remaining);
		return () => clearTimeout(timer);
	});
	const statusFilter = $derived(getSessionStatusFilter());
	const grouping = $derived(getSessionGrouping());
	const matching = $derived(filtered.filter((session) => statusFilter === null || sessionMatchesStatus(session, statusFilter)));
	const settledCount = $derived(sessionList.settledCount);
	const fullArrangement = $derived(projectSessionList(
		matching,
		grouping,
		sessionState.now,
		(session) => {
			const slug = session.projectSlug;
			return { key: slug, label: projectDisplayName(slug) };
		},
	));
	// Reveal rows in their rendered order so old pins and urgent sessions retain
	// their priority over recently changed idle rows.
	const arrangement = $derived.by(() => {
		if (currentSearchQuery() !== null) return fullArrangement;
		let remaining = browsePage.limit;
		const take = (sessions: SessionInfo[], floor = 0) => {
			const visible = sessions.slice(0, Math.max(remaining, floor));
			remaining = Math.max(remaining - visible.length, 0);
			return visible;
		};
		return {
			pinned: take(fullArrangement.pinned),
			// The project tree bounds its own rows, per project.
			sections: grouping === "project" ? fullArrangement.sections : fullArrangement.sections
				.map((section) => ({ ...section, sessions: take(section.sessions) }))
				.filter((section) => section.sessions.length > 0),
			// The shelf previews two rows even when live rows fill the page.
			settled: take(fullArrangement.settled, 2),
			snoozed: take(fullArrangement.snoozed),
		};
	});
	// Chips count only live rows: settled and snoozed sets grow without bound.
	const live = $derived(filtered.filter((session) => session.settledAt == null && !isSessionSnoozed(session, sessionState.now)));

	const isEmpty = $derived(matching.length === 0 && settledCount.count === 0);
	const searching = $derived(sessionState.searchQuery.trim().length > 0);
	const settledShelfOpen = $derived(searching || uiState.settledShelfOpen);
	const snoozedShelfOpen = $derived(searching || uiState.snoozedShelfOpen);
	const groupsOpen = $derived({
		pinned: searching || uiState.sessionGroupsOpen.pinned,
		running: searching || uiState.sessionGroupsOpen.running,
		idle: searching || uiState.sessionGroupsOpen.idle,
	});
	const scope = $derived(getSessionScope());
	const tree = $derived(grouping === "project" ? buildProjectTree({
		projects: projectState.projects.filter((project) => scope === null || project.slug === scope),
		sections: fullArrangement.sections,
		sessions: filtered,
		narrowed: searching || statusFilter !== null,
		currentId: sessionState.currentId,
	}) : null);
	const pairedGroups = $derived.by(() => {
		const target = scope && sessionRef(scope);
		return Array.from(machines.values())
			.filter((machine) => scope === null || (target && target.grantId === machine.profile.grantId))
			.map((machine) => {
				const page = sidebarSearch.group(machine);
				const source = searching
					? (page?.hits ?? [])
					: Array.from(machine.rows.values(), (row) => scopedRow(machine.profile, row));
				const rows = source.filter(
					(row) =>
						(scope === null || row.projectSlug === scope) &&
						(statusFilter === null || sessionMatchesStatus(row, statusFilter)),
				);
				return { machine, page, rows, open: expanded[machine.id] ?? true };
			});
	});
	const pairedCandidates = $derived(
		pairedGroups.flatMap(({ machine, rows, open }) =>
			open && machine.phase === "Online" && machine.rights?.interactive ? rows : [],
		),
	);
	const visibleRowIds = $derived([
		...pairedCandidates.map((row) => row.id),
		...(groupsOpen.pinned ? arrangement.pinned.map((session) => session.id) : []),
		...(tree ? tree.flatMap((node) => node.shown) : arrangement.sections.flatMap((section) =>
			(section.key === "running" || section.key === "idle") && !groupsOpen[section.key] ? [] : section.sessions,
		)).map((session) => session.id),
		...(settledShelfOpen ? arrangement.settled.map((session) => session.id) : []),
		...(snoozedShelfOpen ? arrangement.snoozed.map((session) => session.id) : []),
	]);
	const selectCandidates = $derived.by(() => {
		const shown = new Set(visibleRowIds);
		return [...matching.filter((session) => shown.has(session.id)), ...pairedCandidates];
	});

	const drafts = $derived(draftList.rows.filter((draft) => scope === null || draft.projectSlug === scope));
	const scopeLabel = $derived(getSessionScopeLabel(scope));
	const emptyMessage = $derived.by(() => {
		if (searching && filtered.length === 0) return "No matching sessions";
		if (statusFilter === "needs-you") return "That's everything waiting on you.";
		if (statusFilter !== null) {
			const label = statusFilter;
			return `Nothing ${label}${scope === null ? "" : ` in ${scopeLabel}`}`;
		}
		if (scope !== null) return `No sessions in ${scopeLabel}`;
		return "No sessions yet";
	});

	// A trailing "+" whenever another page exists, so the number is always "at
	// least this many" and never claims to be the size of the whole match set.
	// Counting the full set is exactly what this list must never do.
	const searchSummary = $derived.by(() => {
		const query = currentSearchQuery();
		if (query === null) return null;
		if (query.hasMore) return `${filtered.length}+ matches`;
		return filtered.length === 1 ? "1 match" : `${filtered.length} matches`;
	});

	const pagerLoading = $derived(currentSearchQuery()?.loading ?? false);
	// A run of pages, not one request: between pages the loader is briefly idle,
	// and a row that unmounts there resizes the list under the user's scroll.
	const pagerPending = $derived(
		pagerLoading || (currentSearchQuery()?.hasMore ?? matching.length > browsePage.limit),
	);

	const selectionCount = $derived(selectedSessionIds.size);
	const selectedSessions = $derived(selectCandidates.filter((session) => selectedSessionIds.has(session.id)));
	const settleEligible = $derived(selectedSessions.filter((session) => {
		const actions = getSessionActionState(session, sessionState.now);
		return !actions.settled && !actions.settleDisabledReason;
	}));
	const snoozeEligible = $derived(selectedSessions.filter((session) => {
		const actions = getSessionActionState(session, sessionState.now);
		return actions.snoozeVisible && !actions.snoozeDisabledReason;
	}));
	const unpinSelected = $derived(selectedSessions.length > 0 && selectedSessions.every((session) => getSessionActionState(session, sessionState.now).pinned));
	const pinEligible = $derived(selectedSessions.filter((session) => getSessionActionState(session, sessionState.now).pinned === unpinSelected));
	// Like Pin: when every markable row is already unread the verb flips to Read.
	const markable = $derived(selectedSessions.filter((session) => {
		const actions = getSessionActionState(session, sessionState.now);
		return !actions.settled && !actions.snoozed;
	}));
	const allUnread = $derived(markable.length > 0 && markable.every((session) => session.unread === true));
	const unreadEligible = $derived(markable.filter((session) => (session.unread === true) === allUnread));
	const allSelected = $derived(
		selectCandidates.length > 0 &&
			selectCandidates.every((s) => selectedSessionIds.has(s.id)),
	);

	const unavailableProjectLabels = $derived(
		projectState.projects.filter((project) => project.unavailableReason != null).map((project) => projectDisplayName(project.slug)),
	);

	// Prune stale selections when the session list changes externally
	$effect(() => {
		if (!selectMode) return;
		const validIds = new Set(selectCandidates.map((s) => s.id));
		const pruned = new Set([...selectedSessionIds].filter((id) => validIds.has(id)));
		if (pruned.size !== selectedSessionIds.size) {
			selectedSessionIds = pruned;
		}
	});

	// Browse scopes filter the complete live collection; search scopes are paged
	// by the server and need a fresh first page.
	let loadedScope = untrack(() => scope);
	$effect(() => {
		if (scope === loadedScope) return;
		loadedScope = scope;
		browsePage.limit = DAEMON_SESSION_PAGE_SIZE;
		const query = untrack(() => localSearchValue);
		if (query.trim()) requestRemoteSearch(query);
	});

	// Exit select mode when the shown list becomes empty.
	$effect(() => {
		if (selectMode && visibleRowIds.length === 0 && !pagerLoading) {
			resetSelectMode();
		}
	});

	// Keyed rows may be moved or destroyed while focused. Restore by identity,
	// or take the row that replaced its old position when it leaves the list.
	$effect(() => {
		const ids = visibleRowIds;
		const id = focusedRowId;
		if (!id) return;
		void tick().then(() => {
			if (focusedRowId !== id) return;
			const rows = Array.from(document.querySelectorAll<HTMLAnchorElement>("#session-list .session-item[data-session-id]"));
			if (rows.length === 0) {
				focusedRowId = null;
				document.getElementById("session-list-scroller")?.focus();
				return;
			}
			// Only recover focus the list itself dropped; never pull it from elsewhere.
			const current = document.activeElement;
			if (current && current !== document.body && !rows.includes(current as HTMLAnchorElement)) return;
			const nextIndex = Math.min(focusedRowIndex, rows.length - 1);
			const row = rows.find((element) => element.dataset["sessionId"] === id) ?? rows[nextIndex];
			if (!row) return;
			focusedRowId = row.dataset["sessionId"] ?? null;
			focusedRowIndex = rows.indexOf(row);
			if (document.activeElement !== row) row.focus();
		});
		void ids;
	});

	// Searches every project the daemon knows about, not just this one, and pages
	// the matches. The store drops responses for a superseded query, so the
	// debounce does not need to re-check what was typed since.
	function requestRemoteSearch(query: string) {
		sessionList.search(query);
	}

	function clearSearch() {
		if (debounceTimer !== undefined) clearTimeout(debounceTimer);
		localSearchValue = "";
		setSearchQuery("");
		sessionList.search("");
	}

	function handleSearchInput(text: string) {
		localSearchValue = text;

		// Apply local filter immediately
		setSearchQuery(localSearchValue);

		// Debounce remote search
		if (debounceTimer !== undefined) clearTimeout(debounceTimer);
		if (localSearchValue.trim()) {
			debounceTimer = setTimeout(() => {
				requestRemoteSearch(localSearchValue);
			}, 300);
		} else {
			sessionList.search("");
		}
	}

	function handleContextMenu(session: SessionInfo, anchor: HTMLElement, trigger?: "touch") {
		// Open context menu for this session
		ctxMenuOpened = session;
		ctxMenuAnchor = anchor;
		ctxMenuPresentation = trigger === "touch" ? "sheet" : "menu";
	}

	function handleCloseContextMenu() {
		ctxMenuOpened = null;
		ctxMenuAnchor = null;
	}

	function handleCtxRename(id: string) {
		// Set reactive state — SessionItem with matching id enters rename mode
		renamingSessionId = id;
	}

	function sessionCommandHost(getSession: () => SessionInfo | null): SessionCommandHost {
		return {
			rename: () => { const session = getSession(); if (session) handleCtxRename(session.id); },
			select: () => { const session = getSession(); if (session) handleEnterSelect(session.id); },
		};
	}

	function handleRenameEnd() {
		renamingSessionId = null;
	}

	function handleRowFocus(event: FocusEvent) {
		const target = event.target;
		if (!(target instanceof HTMLAnchorElement) || !target.matches("#session-list .session-item")) {
			focusedRowId = null;
			return;
		}
		focusedRowId = target.dataset["sessionId"] ?? null;
		focusedRowIndex = Array.from(document.querySelectorAll("#session-list .session-item")).indexOf(target);
	}

	function isEditable(target: EventTarget | null): boolean {
		return target instanceof HTMLElement &&
			(target.closest("input, textarea, select, [contenteditable]") !== null || target.isContentEditable);
	}

	function handleListKeydown(event: KeyboardEvent) {
		if (selectMode) {
			if (event.key === "Escape" && event.target instanceof Element && event.target.closest("#session-list")) {
				event.preventDefault();
				resetSelectMode();
			}
			return;
		}
		if (event.defaultPrevented || event.repeat || event.altKey) return;
		if (isEditable(event.target) || document.querySelector('dialog:modal, [role="dialog"], [role="menu"]') || renamingSessionId) return;
		if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "z") {
			// Only an Undo answers ⌘Z: a toast's primary action can also be a
			// forward step ("Switch and resend") that must never fire by accident.
			const toast = [...uiState.toasts].reverse().find((item) => item.actions.some((action) => action.label === "Undo"));
			const undo = toast?.actions.find((action) => action.label === "Undo");
			if (toast && undo) {
				event.preventDefault();
				undo.run?.();
				dismissToast(toast.id);
			}
			return;
		}
		if (event.metaKey || event.ctrlKey || (event.shiftKey && event.key !== "?")) return;
		if (event.key === "?") {
			event.preventDefault();
			shortcutReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
			shortcutSheetOpen = true;
			return;
		}
		if (/^[0-9]$/.test(event.key)) {
			const index = Number(event.key) - 1;
			if (event.key === "0" || projectState.projects[index]) {
				event.preventDefault();
				setSessionScope(event.key === "0" ? null : projectState.projects[index]?.slug ?? null);
			}
			return;
		}
		const rows = Array.from(document.querySelectorAll<HTMLAnchorElement>("#session-list .session-item[data-session-id]"));
		if (event.key === "j" || event.key === "k") {
			if (rows.length === 0) return;
			const current = rows.indexOf(document.activeElement as HTMLAnchorElement);
			const active = rows.findIndex((row) => row.dataset["sessionId"] === sessionState.currentId);
			let next: number;
			if (current < 0) next = active < 0 ? 0 : active;
			else next = Math.max(0, Math.min(rows.length - 1, current + (event.key === "j" ? 1 : -1)));
			event.preventDefault();
			rows[next]?.focus();
			rows[next]?.scrollIntoView({ block: "nearest" });
			return;
		}
		const row = document.activeElement;
		if (!(row instanceof HTMLAnchorElement) || !row.matches("#session-list .session-item")) return;
		const session = filtered.find((item) => item.id === row.dataset["sessionId"]);
		if (!session) return;
		runSessionCommandShortcut(event, getSessionCommands(session, sessionState.now, sessionCommandHost(() => session), "center"));
	}

	function closeShortcutSheet() {
		shortcutSheetOpen = false;
		const target = shortcutReturnFocus;
		shortcutReturnFocus = null;
		void tick().then(() => target?.focus());
	}

	function resetSelectMode() {
		uiState.selectMode = false;
		selectedSessionIds = new Set();
	}

	function handleEnterSelect(id?: string) {
		selectedSessionIds = id ? new Set([id]) : new Set();
		uiState.selectMode = true;
	}

	function handleToggleSelection(id: string) {
		const next = new Set(selectedSessionIds);
		if (next.has(id)) {
			next.delete(id);
		} else {
			next.add(id);
		}
		selectedSessionIds = next;
	}

	function handleToggleSelectAll() {
		if (allSelected) {
			selectedSessionIds = new Set();
		} else {
			selectedSessionIds = new Set(selectCandidates.map((s) => s.id));
		}
	}

	async function handleBulkChange(kind: "settle" | "pin" | "unread") {
		const { eligible, on } = {
			settle: { eligible: settleEligible, on: true },
			pin: { eligible: pinEligible, on: !unpinSelected },
			unread: { eligible: unreadEligible, on: !allUnread },
		}[kind];
		if (bulkPending || eligible.length === 0) return;
		bulkPending = true;
		// A cancelled Settle confirm returns without completing; clear pending anyway.
		try {
			await runBulkChange(kind, { eligible, selectedCount: selectedSessions.length, oncomplete: resetSelectMode }, on);
		} finally {
			bulkPending = false;
		}
	}

	function handleOpenBulkSnooze() {
		if (bulkPending || snoozeEligible.length === 0) return;
		snoozePlacement = window.matchMedia("(hover: hover) and (pointer: fine)").matches ? "center" : "sheet";
		snoozeSheetNow = serverNow();
		bulkSnoozeOpen = true;
	}

	async function handleBulkSnooze(until: number | null) {
		if (bulkPending || snoozeEligible.length === 0) return;
		bulkPending = true;
		await runBulkSnooze({ eligible: snoozeEligible, selectedCount: selectedSessions.length, oncomplete: () => {
			bulkPending = false;
			resetSelectMode();
		} }, until, snoozeSheetNow);
	}

	async function handleBulkDelete() {
		if (bulkPending || selectionCount === 0) return;
		bulkPending = true;
		const count = selectionCount;
		const label = count === 1 ? "1 session" : `${count} sessions`;
		const selected = selectedSessions.map((session) => ({ projectSlug: session.projectSlug, sessionId: session.id, originId: getBrowserClientId() }));
		let targets: Awaited<ReturnType<typeof confirmSessionDeletion>>;
		try {
			targets = await confirmSessionDeletion(
				selected,
				`Delete ${label}? These sessions and their history will be permanently removed.`,
			);
		} catch {
			showToast("Couldn't inspect worktrees. The sessions were kept.", { variant: "warn" });
			bulkPending = false;
			return;
		}
		if (targets) {
			// Snapshot the rows, then clear selection so the UI responds at once.
			// The list is cross-project, so each row deletes in its own project.
			resetSelectMode();
			const results = await Promise.allSettled(
				targets.map(deleteAsking),
			);
			const warnings = results.flatMap((result) => result.status === "fulfilled" ? result.value?.worktreeWarnings ?? [] : []);
			if (warnings.length > 0) showToast(`Sessions deleted. ${warnings.join("; ")}`, { variant: "warn" });
			void refreshListedSessions();
			const failed = results.filter((r) => r.status === "rejected").length;
			if (failed > 0) {
				toastFailure(
					failed === 1
						? "Couldn't delete 1 session"
						: `Couldn't delete ${failed} sessions`,
					"warn",
				)(results.find((result) => result.status === "rejected")?.reason);
			}
		}
		bulkPending = false;
	}

</script>

<!-- A click anywhere forgets the focused row; focusin re-records it if the click landed on one. -->
<svelte:window onkeydown={handleListKeydown} onfocusin={handleRowFocus} onpointerdown={() => { focusedRowId = null; }} />

<div id="session-list" class="flex-1 flex flex-col overflow-hidden">
	{#if routerState.sessionNotFound}
		<Banners
			banners={[{ id: "session-not-found", variant: "warning", icon: "alert-triangle", text: "Session not found. That session no longer exists.", dismissible: true }]}
			ondismiss={() => { routerState.sessionNotFound = false; }}
		/>
	{/if}
	<SessionListHeader {selectMode} {selectionCount} {allSelected} onselectall={handleToggleSelectAll} ondone={resetSelectMode} />
	<SessionListFilters {localSearchValue} {live} {searchSummary} onsearchinput={handleSearchInput} onclearsearch={clearSearch} {onaddproject} />
	{#if searching}<SearchStatus search={sidebarSearch}/>{/if}
	{#if pairedGroups.length > 0}
		<div class="max-h-[40%] shrink-0 overflow-y-auto border-b border-settings-separator px-2 py-1">
			{#each pairedGroups as { machine, page, rows, open } (machine)}
				{@const online = machine.phase === "Online"}
				{@const interactive = online && machine.rights?.interactive}
				<Button variant="ghost" size="content" class="min-h-[36px] w-full px-2" aria-expanded={open} onclick={() => expanded[machine.id] = !open}>
					<span class="flex w-full min-w-0 items-center gap-2 text-xs font-medium">
						<Icon name="laptop" size={14} class="shrink-0" />
						<span class="truncate">{machine.profile.name}</span>
						<span class="shrink-0 text-text-muted"> · {machine.drain ? "Draining" : machine.phase}</span>
						<Icon name={open ? "chevron-down" : "chevron-right"} size={14} class="ml-auto shrink-0" />
					</span>
				</Button>
				{#if open}
					{#if !searching && !selectMode && interactive}
						{#each machine.projects as project (project.slug)}
							<Button variant="ghost" size="content" class="min-h-[34px] w-full px-2" tone="accent" ariaLabel={`New session on ${project.slug}`} onclick={() => selection.openDraft(scopedId(machine.profile, project.slug))}>
								<span class="w-full truncate text-left text-sm">+ New session · {project.title}</span>
							</Button>
						{/each}
						{#each machine.drafts as draft (draft.draftId)}
							<Button variant="ghost" size="content" class="min-h-[34px] w-full px-2" onclick={() => navigate(getDraftHref(scopedId(machine.profile, draft.draftId), scopedId(machine.profile, draft.projectSlug)))}>
								<span class="w-full truncate text-left text-sm">Draft · {draft.firstLine}</span>
							</Button>
						{/each}
					{/if}
					{#each rows as row (row.id)}
						{@const stamp = row.updatedAt === undefined ? null : new Date(row.updatedAt).getTime()}
						{@const active = sessionState.currentId === row.id}
						{#if selectMode && interactive}
							<Button variant="settings" aria-pressed={selectedSessionIds.has(row.id)} onclick={() => handleToggleSelection(row.id)} data-testid="paired-select">{selectedSessionIds.has(row.id) ? "✓ " : ""}{row.title}</Button>
						{:else if !selectMode}
							<div class="flex min-w-0 items-center rounded-lg {active ? 'bg-selection' : 'hover:bg-hover'}">
								<Button variant="ghost" size="content" hoverFill="none" disabled={!online} onclick={() => navigate(getSessionHref(row.id))}
									data-testid="paired-session" data-session-id={localId(row.id)} data-environment={machine.id}
									aria-current={active ? "page" : undefined} class="min-w-0 flex-1 px-2 py-2">
									<span class="flex w-full min-w-0 flex-col gap-1 text-left">
										<span class="sr-only">{machine.profile.name}</span>
										<span class="truncate text-sm text-text">{row.title || "New Session"}</span>
										<span class="flex items-center gap-1 text-xs text-text-muted">
											<span class="truncate">{localId(row.projectSlug)}</span>
											<span class="shrink-0">· {online ? (interactive ? "Interactive" : "Read only") : machine.phase}</span>
											{#if stamp !== null}<span class="ml-auto shrink-0">{Math.max(0, Math.floor((machine.clock.now - stamp) / 60000))}m</span>{/if}
										</span>
									</span>
								</Button>
								{#if interactive}
									{@const action = row.archivedAt ? "Restore" : "Archive"}
									<Button variant="ghost" size="row-action" class="mr-2 shrink-0" touchTarget title={action}
										ariaLabel={`${action} ${row.title}`} onclick={() => sessionCommandActions.archive(row, row.archivedAt == null)}>
										<Icon name={row.archivedAt ? "undo" : "archive"} size={14} />
									</Button>
								{/if}
							</div>
						{/if}
					{/each}
					{#if searching && page?.more && !page.failure}
						<Button variant="settings" disabled={page.loading} onclick={() => page.fetch()}>Show more on {machine.profile.name}</Button>
					{/if}
				{/if}
			{/each}
		</div>
		<div class="flex items-center gap-2 px-4 pt-2 text-xs text-text-muted">
			<Icon name="monitor" size={14} class="shrink-0" />
			<span class="truncate">This machine · {location.host}</span>
		</div>
	{/if}
	{#if feedStale}
		<div class="px-3.5 py-1 text-xs text-text-dimmer font-sans" data-testid="session-list-stale">May be out of date</div>
	{/if}
	{#if selectMode && selectionCount === 0}
		<div class="mx-3 mb-2 flex shrink-0 items-center gap-2 rounded-lg border border-dashed border-accent px-2.5 py-2 text-xs text-text-secondary font-sans" data-testid="select-hint">
			<Icon name="circle-check" size={15} class="shrink-0 text-accent" />
			Pick sessions to act on, then choose an action below.
		</div>
	{/if}
	<SessionListRows {arrangement} {fullArrangement} {settledCount} {tree} {drafts} reorderable={!searching && statusFilter === null && scope === null} {isEmpty} {emptyMessage} {statusFilter} {searching} filteredLength={filtered.length} {groupsOpen} {snoozedShelfOpen} {settledShelfOpen} {pagerPending} {unavailableProjectLabels} {selectMode} {selectedSessionIds} menuOpenId={ctxMenuSession?.id} {renamingSessionId} {getProjectLabel} {getProjectAccent} oncontextmenu={handleContextMenu} ontoggleselection={handleToggleSelection} onrenamestart={handleCtxRename} onrenameend={handleRenameEnd} />
	{#if selectMode}
		<SessionListBulkBar settleCount={settleEligible.length} snoozeCount={snoozeEligible.length} pinCount={pinEligible.length} unreadCount={unreadEligible.length} {selectionCount} {unpinSelected} {allUnread} {bulkPending} onsettle={() => { void handleBulkChange("settle"); }} onsnooze={handleOpenBulkSnooze} onpin={() => { void handleBulkChange("pin"); }} onunread={() => { void handleBulkChange("unread"); }} ondelete={handleBulkDelete} />
	{/if}
</div>

<!-- Session context menu (rendered outside the scrollable area for proper z-index) -->
{#if !selectMode && ctxMenuSession && ctxMenuAnchor}
	<SessionContextMenu
		session={ctxMenuSession}
		anchor={ctxMenuAnchor}
		projectLabel={getProjectLabel(ctxMenuSession)}
		projectAccent={getProjectAccent(ctxMenuSession)}
		branch={ctxMenuSession.git?.branch}
		presentation={ctxMenuPresentation}
		now={sessionState.now}
		host={sessionCommandHost(() => ctxMenuSession)}
		onclose={handleCloseContextMenu}
	/>
{/if}

<ShortcutSheet open={shortcutSheetOpen} onclose={closeShortcutSheet} />

{#if bulkSnoozeOpen}
	<SnoozeSheet
		open={true}
		placement={snoozePlacement}
		sessionTitle={`${snoozeEligible.length} ${snoozeEligible.length === 1 ? "session" : "sessions"}`}
		now={snoozeSheetNow}
		onclose={() => { bulkSnoozeOpen = false; }}
		onsnooze={(until) => { void handleBulkSnooze(until); }}
	/>
{/if}
