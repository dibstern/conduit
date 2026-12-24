<script lang="ts">
	import type { Machine } from "../../transport/environments.svelte.js";
	import { projectInstances } from "../../stores/instance.svelte.js";
	import type { Rpc } from "effect/rpc";
	import { onMount, tick, untrack } from "svelte";
	import { leastUsedColor, PROJECT_PALETTE, type ProjectColor } from "../../../contracts/project-color.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import type { SessionMode } from "../../../contracts/project-file.js";
	import {
		type FindFolders,
		ProjectSaveRejected,
		type FindFoldersResponse,
		type SaveProject,
		type SaveProjectResponse,
	} from "../../transport/ws-rpc.js";
	import { type FolderIssue, labelProjectFolders } from "../../../project-folders.js";
	import { issueText } from "./folder-issue-text.js";
	import {
		addFolder,
		check,
		createDraft,
		folderPath,
		isDirty,
		makeMain,
		removeFolder,
		rename,
		type ProjectDraft,
	} from "../../../project-draft.js";
	import type { OpenCodeInstance, ProjectInfo } from "../../types.js";
	import { getAvailableInstances } from "../../stores/discovery.svelte.js";
	import { getInstanceById } from "../../stores/instance.svelte.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import { failureLine } from "../../transport/rpc-errors.js";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import ColourSwatches from "../ui/ColourSwatches.svelte";
	import HueSlider from "../ui/HueSlider.svelte";
	import ProjectSquare from "../session/ProjectSquare.svelte";
	import { PROJECT_SWATCHES, projectColor } from "../session/session-list-project.js";
	import Dialog from "../ui/Dialog.svelte";
	import Disclosure from "../ui/Disclosure.svelte";
	import Field from "../ui/Field.svelte";
	import Select from "../ui/Select.svelte";
	import SheetChrome from "../ui/SheetChrome.svelte";
	import Surface from "../ui/Surface.svelte";
	import Textarea from "../ui/Textarea.svelte";
	import TextInput from "../ui/TextInput.svelte";
	import FolderPicker from "./FolderPicker.svelte";

	let {
		open,
		project,
		projects = [],
		machine,
		instances = machine ? (machine.accounts ? projectInstances(machine.accounts, []) : []) : undefined,
		onclose,
		onsaved,
		returnFocus,
		findFolders = (input) => rpc("FindFolders", input, machine),
		saveProject = (input) => rpc("SaveProject", input, machine),
	}: {
		machine?: Machine | undefined;
		open: boolean;
		/** Opens the dialog in Edit mode for this project. */
		project?: ProjectInfo | undefined;
		projects?: readonly ProjectInfo[];
		instances?: readonly Pick<OpenCodeInstance, "id" | "name" | "capabilities">[];
		onclose: () => void;
		onsaved?: (response: SaveProjectResponse) => void;
		returnFocus?: () => HTMLElement | null;
		findFolders?: (input: Rpc.PayloadConstructor<typeof FindFolders>) => Promise<FindFoldersResponse>;
		saveProject?: (input: Rpc.PayloadConstructor<typeof SaveProject>) => Promise<SaveProjectResponse>;
	} = $props();

	const uid = $props.id();
	const titleId = `${uid}-title`;
	const hintId = `${uid}-hint`;
	let draft = $state<ProjectDraft>(createDraft());
	let setupScript = $state("");
	let sessionMode = $state<SessionMode | "">("");
	let gitInit = $state(true);
	let color = $state<ProjectColor>("violet");
	let customHue = $state(210);
	let advancedOpen = $state(false);
	let saving = $state(false);
	let attemptedSave = $state(false);
	let saveIssues = $state<readonly FolderIssue[]>([]);
	let addIssues = $state<readonly FolderIssue[]>([]);
	let saveError = $state("");
	let picker = $state<FolderPicker>();
	const isPhone = $derived(sessionViewState.compact);
	let viewportHeight = $state(0);
	let keyboardInset = $state(0);
	let saveVersion = 0;

	const original = $derived(createDraft(project));
	const setupValue = $derived(setupScript.trim() ? setupScript : "");
	const advancedSummary = $derived(`${sessionMode === "local" ? "Local folder" : sessionMode === "worktree" ? "New worktree" : "Global default"} · ${setupScript.trim().split("\n")[0] || "no script"}`);
	const folderRoots = $derived(labelProjectFolders(draft.folders.map(folderPath)));
	const unsupportedProviders = $derived((instances ?? getAvailableInstances().map(({ id, label, capabilities }) => ({
		id, name: getInstanceById(id)?.name ?? label, capabilities,
	}))).filter((instance) => instance.capabilities?.supportsMultiFolder === false));
	const issues = $derived(check(draft, project ? projects.filter(({ slug }) => slug !== project.slug) : []));
	const permissionIssues = $derived(saveIssues.filter((issue) => issue.kind === "permission-denied"));
	const errors = $derived([
		...(draft.folders.length || attemptedSave ? issues.errors : []),
		...addIssues,
		...saveIssues.filter((issue) => issue.kind !== "permission-denied"),
	]);
	const canSave = $derived(
		!saving && issues.errors.length === 0 && !issues.nameError && (!project || isDirty(draft, original) || setupValue !== (project.setupScript ?? "") || sessionMode !== (project.sessionMode ?? "") || color !== (project.color ?? "violet")),
	);

	onMount(() => {
		const viewport = window.visualViewport;
		function measure(): void {
			viewportHeight = Math.round(viewport?.height ?? window.innerHeight);
			keyboardInset = Math.max(0, window.innerHeight - viewportHeight - (viewport?.offsetTop ?? 0));
		}
		measure();
		viewport?.addEventListener("resize", measure);
		viewport?.addEventListener("scroll", measure);
		window.addEventListener("resize", measure);
		return () => {
			viewport?.removeEventListener("resize", measure);
			viewport?.removeEventListener("scroll", measure);
			window.removeEventListener("resize", measure);
		};
	});

	$effect(() => {
		if (!open) {
			saveVersion++;
			return;
		}
		draft = original;
		setupScript = project?.setupScript ?? "";
		sessionMode = project?.sessionMode ?? "";
		// Saved settings are never hidden behind a closed fold.
		advancedOpen = Boolean(project?.sessionMode || project?.setupScript?.trim());
		// Edit opens on the colour the sidebar paints; Add previews the server's pick.
		// Untracked: a project list refresh must not reset the colour mid-edit.
		// Read from a local: reading `color` here would make every swatch click re-run this reset.
		const initial = project ? (project.color ?? "violet") : untrack(() => leastUsedColor(projects));
		color = initial;
		customHue = typeof initial === "number" ? initial : 210;
		addIssues = [];
		saveIssues = [];
		saveError = "";
		attemptedSave = false;
		gitInit = true;
		saving = false;
		void tick().then(() => {
			if (open) picker?.focus();
		});
	});

	function changed(next: ProjectDraft): void {
		draft = next;
		saveIssues = [];
		saveError = "";
		addIssues = [];
	}

	function changeFolders(next: ProjectDraft): void {
		changed(next);
		picker?.focus();
	}

	function toggleFolder(entry: FindFoldersResponse["entries"][number]): void {
		if (saving) return;
		if (draft.folders.some((folder) => folderPath(folder) === entry.path)) {
			changeFolders(removeFolder(draft, entry.path));
			return;
		}
		const result = addFolder(draft, entry.exists ? entry.path : { path: entry.path, create: { gitInit } });
		changeFolders(result.draft);
		addIssues = result.errors;
	}

	async function save(): Promise<void> {
		if (saving) return;
		attemptedSave = true;
		if (!canSave) return;
		const version = ++saveVersion;
		saving = true;
		saveIssues = [];
		saveError = "";
		try {
			const response = await saveProject({
				...(project ? { slug: project.slug } : {}),
				title: draft.name,
				folders: draft.folders,
				color,
				...(setupValue ? { setupScript: setupValue } : project?.setupScript ? { setupScript: "" } : {}),
				...(sessionMode ? { sessionMode } : project?.sessionMode ? { sessionMode: null } : {}),
			});
			if (!open || version !== saveVersion) return;
			onsaved?.(response);
			onclose();
		} catch (error) {
			if (!open || version !== saveVersion) return;
			if (error instanceof ProjectSaveRejected) saveIssues = error.issues;
			else saveError = failureLine(error, "Couldn't save the project. Try again.");
		} finally {
			if (version === saveVersion) saving = false;
		}
	}

	function handleKeydown(event: KeyboardEvent): void {
		if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing && !event.defaultPrevented) {
			event.preventDefault();
			if (!picker?.toggleBrowsedFolder()) void save();
		}
	}
</script>

{#snippet folderChips()}
	{#if draft.folders.length === 0}
		<p class="py-[12px] text-[12px] text-text-muted">No folders added yet</p>
	{:else}
		<ul aria-label="Project folders" class="flex gap-[6px] {isPhone ? 'flex-wrap' : 'flex-col'}">
			{#each draft.folders as folder, index (folderPath(folder))}
				{@const path = folderPath(folder)}
				{@const label = folderRoots[index]?.label ?? path}
				{@const repository = project?.repositoryIdentities?.[path]}
				{@const git = project?.git?.folders?.find(({ root }) => root === path) ?? (path === project?.folders[0] && !project?.git?.folders ? project?.git : undefined)}
				<li data-testid="project-folder-chip" data-path={path} aria-label={`${index === 0 ? "Main" : "Extra"} folder: ${path}`}>
					<div class="flex max-w-full items-center gap-[6px] pr-[6px] text-[13px] {isPhone ? 'min-h-[44px] rounded-full bg-chip pl-[10px]' : 'min-h-[38px] rounded-[10px] border border-border-subtle bg-bg-surface py-[3px] pl-[12px] max-md:min-h-[44px]'}">
						<div class="min-w-0 {isPhone ? '' : 'flex-1'}" title={path}>
							<span class="block truncate">{label}</span>
							{#if repository || git}
								<span class="block break-all text-[9px] text-text-muted">{repository?.name ?? label} · {git?.branch ?? (git?.head ? `Detached at ${git.head}` : "Branch unavailable")}</span>
							{:else if project?.folders.includes(path) && project.repositoryIdentities !== undefined}
								<span class="block text-[9px] text-text-muted">Not a git repository</span>
							{/if}
							{#if typeof folder !== "string" && folder.create.gitInit}<span class="text-[9px] text-text-muted">git init</span>{/if}
						</div>
						{#if typeof folder !== "string"}<Badge variant="quiet">new</Badge>{/if}
						{#if index === 0}<Badge variant="accent-solid">Main</Badge>{:else}<Button variant="ghost" size="content" ariaLabel={`Make main: ${path}`} class="text-[10px] text-text-muted max-md:min-h-[44px]" disabled={saving} onclick={() => changeFolders(makeMain(draft, path))}>Make main</Button>{/if}
						<Button variant="ghost" size="content" iconOnly icon="x" iconSize={12} class="h-[18px] w-[18px] max-md:h-[44px] max-md:w-[44px]" ariaLabel={`Remove folder: ${path}`} touchTarget disabled={saving} onclick={() => changeFolders(removeFolder(draft, path))} />
					</div>
				</li>
			{/each}
		</ul>
	{/if}
{/snippet}

{#snippet saveButton()}
	<Button variant="primary" size="content" ariaLabel={project ? "Save" : "Add project"} class={isPhone ? "h-[46px] w-full rounded-full px-[14px] text-[15px] font-medium" : "h-[34px] rounded-full px-[14px] text-[13.5px] font-medium max-md:min-h-[44px]"} loading={saving} disabled={!canSave} onclick={() => void save()}>{project ? "Save" : "Add project"}</Button>
{/snippet}

{#snippet phoneFooter()}
	{@const browse = picker?.folderQuery()}
	<div class="flex flex-col gap-[10px] px-[16px] pt-[12px]">
		{@render folderChips()}
		<div class="flex gap-[8px]">
			{#if browse?.folder}
				<Button variant="secondary" size="content" class="h-[46px] min-w-0 flex-1 truncate rounded-full px-[14px] text-[15px] font-medium" aria-pressed={draft.folders.some((folder) => folderPath(folder) === browse.folder)} disabled={saving} onclick={() => picker?.toggleBrowsedFolder()}>Check “{browse.crumbs.at(-1)?.label}”</Button>
			{/if}
			<div class="min-w-0 flex-1">{@render saveButton()}</div>
		</div>
	</div>
{/snippet}

<Dialog {open} {onclose} {returnFocus} labelledBy={titleId} describedBy={hintId} placement={isPhone ? "sheet" : "top"} dismissible={!saving}>
	<SheetChrome
		active={isPhone}
		bodyClass="flex-1"
		maxHeight={`${Math.max(0, viewportHeight - 84)}px`}
		style={isPhone ? `height: ${Math.max(0, viewportHeight - 84)}px; transform: translateY(-${keyboardInset}px);` : undefined}
		bottomPadding={30}
		footer={isPhone ? phoneFooter : undefined}
		onkeydown={handleKeydown}
	>
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<Surface
		variant={isPhone ? "bare" : "card"}
		radius="none"
		elevation={isPhone ? "none" : "modal"}
		class={isPhone ? "project-dialog flex w-full flex-col gap-[14px] px-[16px] pt-[4px]" : "project-dialog flex w-[800px] max-w-[calc(100vw-24px)] flex-col rounded-[16px] max-md:w-screen max-md:max-w-none max-md:rounded-none max-md:border-x-0"}
		style={isPhone ? undefined : "max-height: 80dvh; "}
		data-testid="project-dialog"
		onkeydown={isPhone ? undefined : handleKeydown}
	>
		<header class="flex shrink-0 items-start gap-[10px] {isPhone ? '' : 'border-b border-border-subtle px-[20px] pt-[18px] pb-[14px]'}">
			<div class="min-w-0 flex-1">
				<h2 id={titleId} class="text-[17px] font-semibold text-text">{project ? "Edit project" : "Add a project"}</h2>
				<p id={hintId} class={isPhone ? "sr-only" : "mt-[2px] text-[13px] text-text-secondary"}>Pick one or more folders. The first is the project's main folder.</p>
			</div>
			<Button variant="ghost" size="sm" iconOnly icon="x" iconSize={18} ariaLabel="Close" touchTarget disabled={saving} onclick={onclose} />
		</header>
		<div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
			<!-- Desktop: the browser on the left, the live preview on the right; narrower windows stack them. -->
			<div class={isPhone ? "flex flex-col gap-[14px]" : "grid min-[860px]:grid-cols-[minmax(0,1fr)_330px]"}>
				<div data-testid="project-dialog-browser" class={isPhone ? "flex flex-col gap-[9px]" : "flex min-w-0 flex-col gap-[12px] border-border-subtle px-[20px] py-[16px] max-[860px]:border-b min-[860px]:border-r"}>
					<FolderPicker bind:this={picker} selectedPaths={draft.folders.map(folderPath)} ontoggle={toggleFolder} {findFolders} bind:gitInit disabled={saving} />
					{#if permissionIssues.length}<div role="alert" class="break-words text-[11px] text-error">{#each permissionIssues as issue}<p>{issueText(issue)}</p>{/each}</div>{/if}
				</div>
				<div data-testid="project-dialog-preview" class={isPhone ? "flex flex-col gap-[14px]" : "flex min-w-0 flex-col gap-[18px] bg-bg-raised p-[20px]"}>
					<div class="flex flex-col items-center gap-[10px]">
						<ProjectSquare label={draft.name} accent={projectColor(color)} size="xl" />
						<TextInput aria-label="Project name" chrome="focus-only" size="content" invalid={Boolean(issues.nameError)} aria-describedby={issues.nameError ? `${uid}-name-error` : undefined} placeholder="Project name" value={draft.name} disabled={saving} oninput={(event) => changed(rename(draft, event.currentTarget.value))} class="w-full rounded-[8px] px-[8px] py-[4px] text-center text-[19px] font-semibold text-text placeholder:text-text-muted hover:bg-bg-alt focus:bg-bg-alt aria-[invalid=true]:text-error" />
					</div>
					<div data-testid="project-colour" class={isPhone ? "flex flex-col gap-[10px] rounded-[16px] border border-border-subtle bg-bg-raised p-[14px]" : "flex flex-col items-center gap-[12px]"}>
						{#if isPhone}<span class="font-mono text-[10.5px] font-semibold uppercase tracking-widest text-text-muted">Colour</span>{/if}
						<ColourSwatches label="Project colour" colours={PROJECT_SWATCHES} dense={!isPhone} value={typeof color === "number" ? "custom" : color} disabled={saving} onchange={(next) => { color = PROJECT_PALETTE.find((name) => name === next) ?? customHue; }} />
						{#if typeof color === "number"}
							<HueSlider label="Custom hue" value={color} paint={projectColor} disabled={saving} onchange={(hue) => { color = hue; customHue = hue; }} />
						{/if}
					</div>
					{#if !isPhone}
						<div class="flex flex-col gap-[8px]">
							<span class="font-mono text-[10.5px] font-semibold uppercase tracking-widest text-text-muted">Folders</span>
							{@render folderChips()}
						</div>
					{/if}
					{#if draft.folders.length > 1 && unsupportedProviders.length > 0}
						<section aria-label="Provider folder support" data-testid="project-provider-capabilities" class="text-[11px] text-text-secondary">
							{#each unsupportedProviders as instance (instance.id)}
								<p>{instance.name} works in the main folder only.</p>
							{/each}
						</section>
					{/if}
					{#if errors.length || saveError || issues.nameError}
						<div role="alert" class="flex flex-col gap-[5px] break-words text-[11px] text-error">
							{#if issues.nameError}<p id={`${uid}-name-error`}>{issues.nameError}</p>{/if}
							{#each errors as issue}<p>{issueText(issue)}{#if issue.kind === "main-taken"}{" "}<Button href={`/?p=${encodeURIComponent(issue.slug)}`} variant="ghost-accent" size="content" touchTarget class="underline" onclick={onclose}>{projects.find((project) => project.slug === issue.slug)?.title ?? issue.slug}</Button>.{/if}</p>{/each}
							{#if saveError}<p>{saveError}</p>{/if}
						</div>
					{/if}
					{#if issues.warnings.length}<div role="status" class="flex flex-col gap-[5px] break-words text-[11px] text-warning">{#each issues.warnings as issue}<p>{issueText(issue)}</p>{/each}</div>{/if}
					<div class={isPhone ? "rounded-[16px] border border-border-subtle bg-bg-raised p-[2px]" : "-mx-[6px]"}>
						<Disclosure look="section" density={isPhone ? "row" : "list"} expanded={advancedOpen} onToggle={() => (advancedOpen = !advancedOpen)} class="rounded-[8px]">
							Advanced
							{#if !advancedOpen}<span class="ml-auto min-w-0 truncate text-[12px] font-normal text-text-muted">{advancedSummary}</span>{/if}
						</Disclosure>
						{#if advancedOpen}
							<div class="flex flex-col gap-[14px] {isPhone ? 'px-[12px] pt-[4px] pb-[12px]' : 'px-[6px] pt-[8px] pb-[6px]'}">
								<Field label="Default session mode" hint="Without a project override, conduit.json takes precedence over the global default.">
									<Select bind:value={sessionMode} aria-label="Default session mode" disabled={saving} touchTarget>
										<option value="">Use global default</option>
										<option value="local">Local folder</option>
										<option value="worktree">New worktree</option>
									</Select>
								</Field>
								<Field label="Setup script" hint="It runs in each new worktree before the agent starts.">
									<Textarea bind:value={setupScript} rows={3} disabled={saving} spellcheck={false} autocapitalize="none" class="font-mono text-xs max-md:text-[16px]" />
								</Field>
							</div>
						{/if}
					</div>
				</div>
			</div>
		</div>
		{#if !isPhone}
		<footer class="flex shrink-0 items-center justify-end gap-[7px] border-t border-border-subtle px-[20px] py-[12px] max-md:pb-[max(12px,env(safe-area-inset-bottom))]">
			<span class="mr-auto text-[12px] text-text-muted max-md:hidden pointer-coarse:hidden">{#if !picker?.folderQuery().isPath}<kbd class="rounded bg-chip px-[5px] py-[1px] font-mono text-[11px] font-medium text-text-secondary">⌘↵</kbd> {project ? "saves" : "adds"}{/if}</span>
			<Button variant="secondary" size="content" class="h-[34px] rounded-full px-[14px] text-[13.5px] font-medium max-md:min-h-[44px]" disabled={saving} onclick={onclose}>Cancel</Button>
			{@render saveButton()}
		</footer>
		{/if}
	</Surface>
	</SheetChrome>
</Dialog>
