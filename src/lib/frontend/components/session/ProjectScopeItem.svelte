<!-- One project in the scope picker. Three ways to remove it, all through the -->
<!-- same confirm: Remove in the desktop pane, a left swipe on touch, or      -->
<!-- Delete/Backspace. F2, the pane's Edit…, or the ⋯ on touch opens the     -->
<!-- project in the Edit dialog.                                              -->

<script lang="ts">
	import { onDestroy } from "svelte";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import type { ProjectInfo } from "../../types.js";
	import { getSwipeStage, MOVEMENT_SLOP_PX } from "../../utils/swipe.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import MenuRadioItem from "../ui/MenuRadioItem.svelte";
	import ProjectSquare from "./ProjectSquare.svelte";
	import { projectColor } from "./session-list-project.js";

	let { project, label, peeked = false, onpeek, onremove, onedit }: {
		project: ProjectInfo;
		label?: string;
		/** The project the desktop pane shows, kept lit while the pointer is over the pane. */
		peeked?: boolean;
		onpeek: (slug: string) => void;
		onremove: (slug: string) => void;
		onedit: (project: ProjectInfo) => void;
	} = $props();

	const name = $derived(label ?? (project.title || project.slug));

	// A touch release can still fire a click on the row; that click must not
	// also pick the project the user just swiped away.
	const CLICK_SUPPRESSION_MS = 450;

	let wrapper: HTMLDivElement | undefined = $state();
	let offset = $state(0);
	let dragging = $state(false);
	let pointer: { id: number; x: number; y: number } | null = null;
	let suppressTimer: ReturnType<typeof setTimeout> | undefined;

	const stage = $derived(getSwipeStage(offset, wrapper?.offsetWidth ?? 0));

	function startSwipe(event: PointerEvent) {
		if (event.pointerType !== "touch" || pointer) return;
		pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
	}

	function moveSwipe(event: PointerEvent) {
		if (event.pointerId !== pointer?.id) return;
		const dx = event.clientX - pointer.x;
		if (!dragging) {
			const dy = event.clientY - pointer.y;
			if (Math.max(Math.abs(dx), Math.abs(dy)) <= MOVEMENT_SLOP_PX) return;
			if (Math.abs(dy) > Math.abs(dx)) { pointer = null; return; }
			dragging = true;
		}
		offset = Math.min(dx, 0);
	}

	function endSwipe(event: PointerEvent) {
		if (event.pointerId !== pointer?.id) return;
		const remove = event.type === "pointerup" && dragging && stage !== "none";
		if (dragging) {
			clearTimeout(suppressTimer);
			suppressTimer = setTimeout(() => { suppressTimer = undefined; }, CLICK_SUPPRESSION_MS);
		}
		pointer = null;
		dragging = false;
		offset = 0;
		if (remove) onremove(project.slug);
	}

	// F2, not a letter: letters belong to the menu's typeahead.
	function handleKeydown(event: KeyboardEvent) {
		if (event.key === "F2") {
			event.preventDefault();
			onedit(project);
			return;
		}
		if (event.key !== "Delete" && event.key !== "Backspace") return;
		event.preventDefault();
		onremove(project.slug);
	}

	onDestroy(() => clearTimeout(suppressTimer));
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	bind:this={wrapper}
	class="relative overflow-hidden"
	onpointerdown={startSwipe}
	onpointermove={moveSwipe}
	onpointerup={endSwipe}
	onpointercancel={endSwipe}
	onclickcapture={(event) => {
		if (suppressTimer === undefined) return;
		event.preventDefault();
		event.stopPropagation();
	}}
>
	{#if offset < 0}
		<div
			aria-hidden="true"
			class="absolute inset-0 flex items-center justify-end gap-1 px-3 font-sans text-sm font-medium {stage === 'none' ? 'bg-error/15 text-error' : 'bg-error text-bg'}"
		>
			<Icon name="trash-2" size={14} />
			{stage === "none" ? "Remove" : "Release to remove"}
		</div>
	{/if}
	<!-- The menu focuses a row on hover and on arrow keys, so focus is what
	     the pane follows. -->
	<MenuRadioItem
		value={project.slug}
		density="touch"
		class="group relative {sessionViewState.compact ? 'pr-[42px]' : 'pointer-coarse:pr-[42px]'} {offset < 0 ? 'bg-bg-alt' : peeked && !sessionViewState.compact ? 'bg-bg' : ''} {dragging ? '' : 'transition-transform duration-150 motion-reduce:transition-none'}"
		style="touch-action: pan-y; transform: translateX({offset}px);"
		aria-keyshortcuts="Delete F2"
		data-project-slug={project.slug}
		onfocus={() => onpeek(project.slug)}
		onkeydown={handleKeydown}
	>
		<!-- Typeahead matches the row's text, so the name leads the DOM and the
		     square, whose initials are text, only leads on screen. -->
		<span class="flex min-w-0 items-center gap-[10px]">
			<span class="order-last flex min-w-0 flex-1 flex-col">
				<span class="truncate">{name}</span>
				<!-- On a phone the token sits under the name; desktop shows it in the pane. -->
				{#if sessionViewState.compact}<span class="truncate font-mono text-[11px] text-text-dimmer">project:{project.slug}</span>{/if}
			</span>
			<ProjectSquare label={name} accent={projectColor(project.color)} />
		</span>
		<!-- Touch has no hover to raise the pane, so every touch row carries ⋯
		     for the Edit dialog, last in the row after the check, with a 44px
		     hit area on phones. Pointer-only: keyboard users press F2 on the
		     row, so it stays out of the focus order and the a11y tree. Press
		     events stop here or the row would select. -->
		<span class="absolute inset-y-0 right-[8px] flex items-center {sessionViewState.compact ? '' : 'pointer-fine:hidden'}">
			<Button
				variant="toolbar"
				size="content"
				iconOnly
				icon="ellipsis"
				iconSize={15}
				touchTarget
				class="size-[26px] rounded-full"
				title="Edit project (F2)"
				ariaLabel="Edit {name}"
				aria-hidden="true"
				tabindex={-1}
				data-testid="session-scope-edit"
				onpointerdown={(event: PointerEvent) => event.stopPropagation()}
				onpointerup={(event: PointerEvent) => event.stopPropagation()}
				onclick={(event: MouseEvent) => {
					event.stopPropagation();
					onedit(project);
				}}
			/>
		</span>
	</MenuRadioItem>
</div>
