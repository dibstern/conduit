<!-- The scope picker's detail pane: the highlighted project's folders, its -->
<!-- colour, its search token, and Edit and Remove in plain sight. A colour  -->
<!-- picked here saves at once, through the same SaveProject the dialog uses. -->

<script lang="ts">
	import { onDestroy } from "svelte";
	import { PROJECT_PALETTE, type ProjectColor } from "../../../contracts/project-color.js";
	import { labelProjectFolders } from "../../../project-folders.js";
	import { projectState } from "../../stores/project.svelte.js";
	import { toastFailure } from "../../transport/rpc-errors.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import type { ProjectInfo } from "../../types.js";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import ColourSwatches from "../ui/ColourSwatches.svelte";
	import HueSlider from "../ui/HueSlider.svelte";
	import Icon from "../ui/Icon.svelte";
	import ProjectSquare from "./ProjectSquare.svelte";
	import { PROJECT_SWATCHES, projectColor } from "./session-list-project.js";

	let { project, label, onedit, onremove }: {
		project: ProjectInfo;
		label: string;
		onedit: (project: ProjectInfo) => void;
		onremove: (slug: string) => void;
	} = $props();

	// A hue drag fires on every step; only the colour it settles on is saved.
	const SAVE_DELAY_MS = 250;


	// The picked colour shows at once; the shell feed brings it back saved.
	let draft = $state<{ slug: string; color: ProjectColor } | null>(null);
	let saveTimer: ReturnType<typeof setTimeout> | undefined;

	const color = $derived(draft?.slug === project.slug ? draft.color : (project.color ?? "violet"));
	const hue = $derived(typeof color === "number" ? color : 210);

	function pick(next: ProjectColor) {
		draft = { slug: project.slug, color: next };
		clearTimeout(saveTimer);
		saveTimer = setTimeout(save, SAVE_DELAY_MS);
	}

	// Sends the project as it stands with only the colour changed, so the
	// name, folders, setup script and session mode all stay as they are.
	function save() {
		saveTimer = undefined;
		const pending = draft;
		const target = projectState.projects.find((candidate) => candidate.slug === pending?.slug);
		if (!pending || !target) return;
		rpc("SaveProject", {
			slug: target.slug,
			folders: target.folders,
			color: pending.color,
			...(target.title ? { title: target.title } : {}),
			...(target.setupScript ? { setupScript: target.setupScript } : {}),
			...(target.sessionMode ? { sessionMode: target.sessionMode } : {}),
		}).catch((error: unknown) => {
			if (draft === pending) draft = null;
			toastFailure("Couldn't save the colour")(error);
		});
	}

	// bits-ui focuses the menu itself when the pointer leaves a row, and a hue
	// drag focuses the slider; either would strand the row's F2 and Delete.
	function refocusRow(event: Event & { currentTarget: HTMLElement }) {
		event.currentTarget
			.closest('[role="menu"]')
			?.querySelector<HTMLElement>(`[data-project-slug="${CSS.escape(project.slug)}"]`)
			?.focus({ preventScroll: true });
	}

	// Closing the menu right after a pick still saves it.
	onDestroy(() => {
		if (saveTimer === undefined) return;
		clearTimeout(saveTimer);
		save();
	});
</script>

<!-- Pointer-only: every action here has a key on the highlighted row (F2 edits, Delete removes, and colour changes in the
     Edit dialog), so the pane stays out of the a11y tree and the tab order.
     A press keeps focus in the menu, except on the hue slider, which drags. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	aria-hidden="true"
	class="flex min-w-0 flex-col gap-[14px] rounded-[10px] bg-chip p-[16px] text-[12.5px]"
	data-testid="session-scope-peek"
	data-slug={project.slug}
	onmousedown={(event) => {
		if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
	}}
	onpointerenter={refocusRow}
	onchange={refocusRow}
>
	<div class="flex min-w-0 items-center gap-[12px]">
		<ProjectSquare {label} accent={projectColor(color)} size="lg" />
		<span class="truncate text-[15px] font-semibold text-text">{label}</span>
	</div>

	<div class="flex flex-col gap-[8px]">
		<span class="text-[11px] font-semibold uppercase tracking-[0.04em] text-text-dimmer">Folders</span>
		{#each labelProjectFolders(project.folders) as folder, index (folder.root)}
			<div class="flex min-w-0 items-center gap-[8px] text-text" title={folder.root}>
				<Icon name="folder" size={13} class="shrink-0 text-text-dimmer" />
				<span class="truncate">{folder.label}</span>
				{#if index === 0}<Badge variant="accent-solid" class="ml-auto">Main</Badge>{/if}
			</div>
		{/each}
	</div>

	<div class="flex flex-col gap-[8px]">
		<span class="text-[11px] font-semibold uppercase tracking-[0.04em] text-text-dimmer">Colour</span>
		<ColourSwatches dense label="Project colour" colours={PROJECT_SWATCHES} value={typeof color === "number" ? "custom" : color} tabindex={-1} onchange={(next) => pick(PROJECT_PALETTE.find((name) => name === next) ?? hue)} />
		{#if typeof color === "number"}
			<HueSlider label="Custom hue" value={color} paint={projectColor} tabindex={-1} onchange={pick} />
		{/if}
	</div>

	<p class="text-text-dimmer">Search shortcut: <span class="font-mono text-[11px]">project:{project.slug}</span></p>

	<div class="mt-auto flex gap-[8px]">
		<Button
			variant="secondary"
			size="content"
			icon="pencil"
			iconSize={12}
			class="h-[30px] gap-[6px] rounded-full px-[12px] text-[12.5px] font-medium"
			tabindex={-1}
			data-testid="session-scope-peek-edit"
			onclick={() => onedit(draft?.slug === project.slug ? { ...project, color: draft.color } : project)}
		>
			Edit… <kbd class="rounded-[5px] border border-border px-[5px] font-mono text-[10.5px] text-text-dimmer">F2</kbd>
		</Button>
		<Button
			variant="danger-outline"
			size="content"
			class="h-[30px] gap-[6px] rounded-full px-[12px] text-[12.5px] font-medium"
			tabindex={-1}
			data-testid="session-scope-peek-remove"
			onclick={() => onremove(project.slug)}
		>
			Remove <kbd class="rounded-[5px] border border-border px-[5px] font-mono text-[10.5px] text-text-dimmer">Del</kbd>
		</Button>
	</div>
</div>
