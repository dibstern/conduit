<script lang="ts">
	import type { Machine } from "../../transport/environments.svelte.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import { toastFailure } from "../../transport/rpc-errors.js";
	import { confirmRemoveProjects } from "../../stores/project.svelte.js";
	import { toProjectInfoList } from "../../stores/project-state.svelte.js";
	import { sortProjects } from "../../stores/project-tree.svelte.js";
	import type { ProjectInfo } from "../../types.js";
	import Button from "../ui/Button.svelte";

	let { machine }: { machine: Machine } = $props();
	const projects = $derived(sortProjects(toProjectInfoList(machine.projects), [], "manual", machine.projectOrder));
	let editing = $state.raw<ProjectInfo | "new">();
	let ordering = $state(false);

	async function moveUp(index: number) {
		const projectOrder = projects.map((p) => p.slug);
		const slug = projectOrder[index];
		if (!slug || index < 1) return;
		projectOrder.splice(index, 1);
		projectOrder.splice(index - 1, 0, slug);
		ordering = true;
		try {
			await rpc("SetProjectOrder", { projectOrder }, machine);
		} catch (error) {
			toastFailure("Couldn't save the project order")(error);
		} finally {
			ordering = false;
		}
	}
</script>

<details>
	<summary class="cursor-pointer py-2">Projects on {machine.profile.name}</summary>
	{#each projects as project, i (project.slug)}
		{@const name = project.title || project.slug}
		<div class="flex items-center gap-2 py-1">
			<Button variant="settings" ariaLabel={`Edit ${name}`} onclick={() => editing = project}>{name}</Button>
			<Button variant="settings" disabled={!i || ordering} ariaLabel={`Move ${name} up`} onclick={() => moveUp(i)}>Move up</Button>
			<Button variant="settings" tone="error" ariaLabel={`Remove ${name}`} onclick={() => confirmRemoveProjects([project.slug], undefined, {machine,projects,name:machine.profile.name,signal:machine.signal})}>Remove</Button>
		</div>
	{/each}
	<Button variant="settings" onclick={() => editing = "new"}>Add remote project</Button>
</details>

{#if editing}
	{#await import("./ProjectDialog.svelte") then { default: ProjectDialog }}
		<ProjectDialog open {projects} {machine} project={editing === "new" ? undefined : editing}
			onclose={() => editing = undefined} onsaved={() => editing = undefined} />
	{/await}
{/if}
