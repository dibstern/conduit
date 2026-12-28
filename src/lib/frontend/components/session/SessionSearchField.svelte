<!-- One row for both "which sessions" questions: a scope chip that narrows the -->
<!-- list to a repository or project, and the title search. project:<slug>    -->
<!-- stays project-only. The URL holds the scope (stores/session-scope.ts).  -->

<script lang="ts">
	import {machines,scopedId} from "../../stores/environment-session.svelte.js";
	import { confirmRemoveProjects, projectState } from "../../stores/project.svelte.js";
	import {
		getSessionScope,
		getSessionScopeLabel,
		setSessionScope,
		takeScopeToken,
	} from "../../stores/session-scope.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import type { ProjectInfo } from "../../types.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import Menu from "../ui/Menu.svelte";
	import MenuCheckboxItem from "../ui/MenuCheckboxItem.svelte";
	import MenuItem from "../ui/MenuItem.svelte";
	import MenuRadioGroup from "../ui/MenuRadioGroup.svelte";
	import MenuRadioItem from "../ui/MenuRadioItem.svelte";
	import MenuSeparator from "../ui/MenuSeparator.svelte";
	import ProjectPeekPane from "./ProjectPeekPane.svelte";
	import ProjectScopeItem from "./ProjectScopeItem.svelte";
	import ProjectSquare from "./ProjectSquare.svelte";
	import { projectColor } from "./session-list-project.js";
	import Surface from "../ui/Surface.svelte";
	import SearchInput from "../ui/SearchInput.svelte";

	let {
		value,
		oninput,
		onescape,
		onaddproject,
	}: {
		value: string;
		oninput: (text: string) => void;
		onescape: () => void;
		onaddproject?: (() => void) | undefined;
	} = $props();

	// Radio value for "no scope". A project slug is never empty.
	const ALL_PROJECTS = "";

	let input: HTMLInputElement | undefined = $state();
	let scopeChip: HTMLButtonElement | HTMLAnchorElement | undefined = $state();
	let pickerOpen = $state(false);
	// Select mode swaps the scope radios for checkboxes, for removing several
	// projects at once. It lasts only while the menu stays open.
	let selecting = $state(false);
	let selected: readonly string[] = $state([]);
	let editing: ProjectInfo | null = $state(null);
	// The project the desktop pane shows: the last one hovered or arrowed to.
	// "All projects" and the commands leave it be, as the pointer crosses them.
	let peekSlug: string | null = $state(null);
	// Focusing or typing in the input raises the suggestions; they stay up while
	// focus is anywhere in the field, and Escape hides them without leaving it.
	let focused = $state(false);

	// What the field is suggesting for: "" on an empty field, the typed part of
	// a trailing `project:` token, or null once the text is a plain search.
	const scopeQuery = $derived.by(() => {
		if (value.trim() === "") return "";
		return /(?:^|\s)project:(\S*)$/i.exec(value)?.[1]?.toLowerCase() ?? null;
	});
	const scopeOptions = $derived(
		scopeQuery === null
			? []
			: projectState.projects.filter(
					(project) =>
						project.slug.toLowerCase().includes(scopeQuery) ||
						project.title.toLowerCase().includes(scopeQuery),
				),
	);
	const suggesting = $derived(focused && !pickerOpen && scopeQuery !== null);

	const scope = $derived(getSessionScope());
	const scopeLabel = $derived(getSessionScopeLabel(scope));
	const compact = $derived(sessionViewState.compact);
	const peeked = $derived(
		projectState.projects.find((project) => project.slug === peekSlug) ??
			projectState.projects.find((project) => project.slug === scope) ??
			projectState.projects[0],
	);
	// Phones group the rows into cards; desktop keeps one plain list.
	const group = $derived(compact ? "mx-[12px] mb-[18px] overflow-hidden rounded-[16px] border border-border-subtle bg-bg-alt divide-y divide-border-subtle" : "contents");

	// A finished project: token becomes the chip and leaves the text, so the
	// two can never both be on screen saying different things.
	function applyText(text: string, submitted: boolean) {
		const token = takeScopeToken(
			text,
			projectState.projects.map((project) => project.slug),
			submitted,
		);
		if (token === null) {
			oninput(text);
			return;
		}
		setSessionScope(token.slug);
		if (input) input.value = token.text;
		oninput(token.text);
	}

	// Picking a suggestion is the same as finishing the typed token: the chip
	// takes the scope and any half-typed `project:` leaves the text.
	function pickScope(slug: string | null) {
		setSessionScope(slug);
		const text = value.replace(/(^|\s)project:\S*$/i, "$1");
		if (text === value) return;
		if (input) input.value = text;
		oninput(text);
	}

	function setPickerOpen(open: boolean) {
		pickerOpen = open;
		if (open) return;
		selecting = false;
		selected = [];
		peekSlug = null;
	}

	function editProject(project: ProjectInfo) {
		setPickerOpen(false);
		editing = project;
	}

	// The menu closes first so the confirm opens over the list, not the menu.
	async function removeProjects(slugs: readonly string[]) {
		setPickerOpen(false);
		const removed = await confirmRemoveProjects(slugs, () => scopeChip ?? null);
		const current = getSessionScope();
		if (removed && current !== null && slugs.includes(current)) setSessionScope(null);
	}

	function handleFocusOut(event: FocusEvent) {
		const next = event.relatedTarget;
		if (!(next instanceof Node && (event.currentTarget as HTMLElement).contains(next))) {
			focused = false;
		}
	}

	function handleKeydown(event: KeyboardEvent) {
		const field = event.currentTarget as HTMLInputElement;
		if (event.key === "Enter") {
			event.preventDefault();
			applyText(field.value, true);
		} else if (event.key === "Escape") {
			event.preventDefault();
			if (suggesting) focused = false;
			else onescape();
		} else if (
			event.key === "Backspace" &&
			scope !== null &&
			field.selectionStart === 0 &&
			field.selectionEnd === 0
		) {
			// Backspace before the first character deletes the token in front
			// of it, as in any token field: the same as the chip's clear.
			event.preventDefault();
			setSessionScope(null);
		}
	}

	function isEditable(target: EventTarget | null): boolean {
		return (
			target instanceof HTMLElement &&
			(target.isContentEditable ||
				["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
		);
	}

	// `/` to search and Cmd/Ctrl+P to the scope, on pointer devices only: a
	// touch device has no keyboard to press them with, and a stray key from a
	// paired one should not pull focus into a hidden route panel.
	function handleShortcut(event: KeyboardEvent) {
		if (event.defaultPrevented || event.altKey || event.shiftKey) return;
		if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
			return;
		}
		const modifier = event.metaKey || event.ctrlKey;
		if (modifier && event.key.toLowerCase() === "p") {
			event.preventDefault();
			pickerOpen = true;
		} else if (!modifier && event.key === "/" && !isEditable(event.target)) {
			event.preventDefault();
			input?.focus();
		}
	}
</script>

<svelte:window onkeydown={handleShortcut} />

<div
	class="relative flex h-[30px] items-center gap-[6px]"
	data-testid="session-search-field"
	onfocusout={handleFocusOut}
>
	<!-- One pill: "All projects ▾" at rest, a removable "conduit ✕" token once
	     scoped, the same thing `project:conduit` compiles to. -->
	<span class="flex max-w-[60%] shrink-0 items-center {scope !== null ? 'h-[30px] rounded-[9px] bg-chip pr-[6px]' : ''}">
	<!-- Phones get a full-height Projects sheet; desktop a popover with the
	     list on the left and the highlighted project's pane on the right. -->
	<Menu
		bind:open={() => pickerOpen, setPickerOpen}
		ariaLabel="Project scope"
		appearance="final"
		presentation={compact ? "sheet" : "popover"}
		class={compact ? "h-[90dvh]" : undefined}
	>
		{#snippet trigger({ props })}
			<Button
				{...props}
				bind:element={scopeChip}
				variant={scope === null ? "field" : "field-token"}
				size="content"
				touchTarget
				class="min-w-0 font-sans"
				title="Project scope (⌘P)"
				data-testid="session-scope-chip"
			>
				<span class="truncate">{scopeLabel}</span>
				{#if scope === null}<Icon name="chevron-down" size={12} />{/if}
			</Button>
		{/snippet}

		{#if compact}
			<div class="px-[18px] pt-[2px] pb-[14px] text-[28px] font-bold leading-tight tracking-[-0.01em] text-text">Projects</div>
			{@render scopeList()}
		{:else}
			<div class={peeked ? "grid w-[608px] grid-cols-[228px_minmax(0,1fr)] gap-[6px]" : "w-[228px]"}>
				<div class="min-w-0">{@render scopeList()}</div>
				{#if peeked}
					<ProjectPeekPane
						project={peeked}
						label={getSessionScopeLabel(peeked.slug)}
						onedit={editProject}
						onremove={(slug) => void removeProjects([slug])}
					/>
				{/if}
			</div>
		{/if}
	</Menu>
	{#if scope !== null}
		<Button
			variant="toolbar"
			size="content"
			touchTarget
			hoverFill="sidebar"
			class="h-[16px] w-[16px] shrink-0 rounded-full"
			iconOnly
			icon="x"
			iconSize={11}
			title="Show all projects"
			ariaLabel="Clear project scope"
			onclick={() => setSessionScope(null)}
		/>
	{/if}
	</span>

	<SearchInput
		bind:element={input}
		id="session-search-input"
		aria-label="Search sessions"
		shortcut="⌘K"
		placeholder="Search"
		autocomplete="off"
		spellcheck={false}
		{value}
		onfocus={() => { focused = true; }}
		oninput={(event) => {
			focused = true;
			applyText(event.currentTarget.value, false);
		}}
		onkeydown={handleKeydown}
	/>
	{#if suggesting}
		<!-- The scope filters you can use, each with the token that types it.
		     Press events are cancelled so a tap never blurs the input first. -->
		<Surface
			variant="card"
			radius="panel"
			elevation="dropdown"
			class="absolute left-[-1px] right-[-1px] top-full z-[var(--z-dropdown)] mt-[6px] max-h-[60vh] overflow-y-auto py-[6px] font-sans"
			data-testid="session-scope-suggestions"
		>
			<div class="px-[14px] pt-[6px] pb-[5px] font-mono text-[10.5px] font-semibold uppercase leading-none tracking-[0.1em] text-text-dimmer">Scope</div>
			{#if scopeQuery === ""}
				{@render option(null, "All projects", null)}
			{/if}
			{#each scopeOptions as project (project.slug)}
				{@render option(project.slug, project.title || project.slug, `project:${project.slug}`)}
			{:else}
				{#if scopeQuery !== ""}
					<div class="px-[14px] py-[8px] text-[12.5px] text-text-dimmer">No project matches “{scopeQuery}”</div>
				{/if}
			{/each}
		</Surface>
	{/if}
</div>

{#snippet scopeList()}
	{#if selecting}
		<div class={group}>
			{#each projectState.projects as project (project.slug)}
				<MenuCheckboxItem
					density="touch"
					closeOnSelect={false}
					data-testid="session-scope-select-item"
					onfocus={() => { peekSlug = project.slug; }}
					bind:checked={
						() => selected.includes(project.slug),
						(on) => {
							selected = on
								? [...selected, project.slug]
								: selected.filter((slug) => slug !== project.slug);
						}
					}
				>
					<!-- As on the scope rows, the name leads the DOM for typeahead. -->
					<span class="flex min-w-0 items-center gap-[10px]">
						<span class="order-last min-w-0 truncate">{project.title || project.slug}</span>
						<ProjectSquare label={project.title || project.slug} accent={projectColor(project.color)} />
					</span>
				</MenuCheckboxItem>
			{/each}
		</div>
		{#if !compact}<MenuSeparator />{/if}
		<div class={group}>
			<MenuItem
				variant="danger"
				density="touch"
				disabled={selected.length === 0}
				data-testid="session-scope-remove-selected"
				onselect={() => void removeProjects(selected)}
			>
				{selected.length === 0
					? "Remove projects"
					: `Remove ${selected.length} project${selected.length === 1 ? "" : "s"}`}
			</MenuItem>
			<MenuItem
				density="touch"
				closeOnSelect={false}
				onselect={() => { selecting = false; selected = []; }}
			>
				Cancel
			</MenuItem>
		</div>
	{:else}
		<MenuRadioGroup
			value={scope ?? ALL_PROJECTS}
			onvaluechange={(next) => setSessionScope(next === ALL_PROJECTS ? null : next)}
		>
			<div class={group}>
				<MenuRadioItem value={ALL_PROJECTS} density="touch">
					<span class="flex items-center gap-[10px]">
						<span
							aria-hidden="true"
							class="size-[16px] shrink-0 rounded-[4.5px]"
							style:background="conic-gradient(var(--color-project-1) 0 25%, var(--color-project-2) 0 50%, var(--color-project-3) 0 75%, var(--color-project-4) 0)"
						></span>
						All projects
					</span>
				</MenuRadioItem>
			</div>
			{#if projectState.projects.length > 0}
				<div class={group}>
					{#each projectState.projects as project (project.slug)}
						<ProjectScopeItem
							{project}
							label={getSessionScopeLabel(project.slug)}
							peeked={project.slug === peeked?.slug}
							onpeek={(slug) => { peekSlug = slug; }}
							onremove={(slug) => void removeProjects([slug])}
							onedit={editProject}
						/>
					{/each}
				</div>
			{/if}
			{#each machines.values() as machine (machine)}
				<div class={group}>
					{#each machine.projects as project (project.slug)}
						<MenuRadioItem value={scopedId(machine.profile,project.slug)} density="touch">
							{machine.profile.name} · {project.title || project.slug}
						</MenuRadioItem>
					{/each}
				</div>
			{/each}
		</MenuRadioGroup>
		{#if projectState.projects.length > 0 || onaddproject}
			{#if !compact}<MenuSeparator />{/if}
			<div class={group}>
				{#if onaddproject}
					<MenuItem density="touch" onselect={onaddproject}>
						<Icon name="plus" size={14} class="shrink-0 text-accent" />
						<span class="text-accent">Add a project…</span>
					</MenuItem>
				{/if}
				{#if projectState.projects.length > 0}
					<MenuItem
						density="touch"
						closeOnSelect={false}
						data-testid="session-scope-select"
						onselect={() => { selecting = true; }}
					>
						<Icon name="circle-check" size={14} class="shrink-0 text-text-dimmer" />
						Select projects…
					</MenuItem>
				{/if}
			</div>
		{/if}
	{/if}
{/snippet}

{#snippet option(slug: string | null, label: string, token: string | null)}
	<Button
		variant="ghost"
		size="content"
		tone="inherit"
		hoverFill="alt"
		class="flex min-h-[44px] w-full items-center gap-[12px] px-[14px] text-left text-[13.5px] md:min-h-[32px] md:text-[12.5px] {scope === slug ? 'text-text' : 'text-text-secondary'}"
		aria-pressed={scope === slug}
		data-testid="session-scope-option"
		onpointerdown={(event: PointerEvent) => event.preventDefault()}
		onmousedown={(event: MouseEvent) => event.preventDefault()}
		onclick={() => pickScope(slug)}
	>
		<span class="min-w-0 flex-1 truncate">{label}</span>
		{#if token}<span class="shrink-0 font-mono text-[11px] text-text-dimmer">{token}</span>{/if}
		{#if scope === slug}<Icon name="check" size={13} class="shrink-0 text-accent" />{/if}
	</Button>
{/snippet}

{#if editing}
	{#await import("../project/ProjectDialog.svelte") then { default: ProjectDialog }}
		<ProjectDialog
			open
			project={editing}
			projects={projectState.projects}
			onclose={() => { editing = null; }}
			returnFocus={() => scopeChip ?? null}
		/>
	{/await}
{/if}
