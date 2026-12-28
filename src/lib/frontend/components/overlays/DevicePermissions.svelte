<script lang="ts">
	import { devicePermissions, type EnvironmentRights } from "../../../contracts/environment.js";
	import Button from "../ui/Button.svelte";
	import Checkbox from "../ui/Checkbox.svelte";

	let { rights, disabled, inviting = false, change }: {
		rights: EnvironmentRights;
		disabled: boolean;
		inviting?: boolean;
		change: (next: EnvironmentRights) => void;
	} = $props();

	const groups = [
		{ name: "Interactive access", options: [
			["interactive", "Operate tasks"], ["previews", "Control Browser Tabs"],
			["terminalRead", "View terminals"], ["terminalWrite", "Use terminals"],
			["files", "Read files and diffs"], ["sourceControl", "Change source control"],
		] },
		{ name: "Server controls", options: [
			["administrative", "Change settings"], ["providers", "Manage providers"],
			["maintenance", "Maintain server and PIN"], ["projects", "Manage projects"],
			["diagnostics", "View diagnostics and usage"],
		] },
	] as const;
	const current = $derived(devicePermissions(rights));
	// T3 Code's read-only preset and terminal dependency, limited to supported grants.
	const conversations = devicePermissions({ interactive: false, administrative: false });
	const readOnly = devicePermissions({ interactive: false, administrative: false, files: true, diagnostics: true, terminalRead: true });
	const standard = devicePermissions({ interactive: true, administrative: true });
	const admin = { ...standard, manageAccess: true };
	function matches(preset: Required<EnvironmentRights>) {
		return groups.every(group => group.options.every(([key]) => current[key] === preset[key]));
	}
	const preset = $derived(current.manageAccess ? "Admin" : matches(standard) ? "Standard" : matches(readOnly) ? "Read only" :
		Object.values(current).some(Boolean) ? "Custom" : "Conversations only");

	function toggle(key: keyof EnvironmentRights, checked: boolean) {
		const next = { ...current, [key]: checked };
		if (key === "terminalWrite" && checked) next.terminalRead = true;
		if (key === "terminalRead" && !checked) next.terminalWrite = false;
		if (key === "sourceControl" && checked) next.files = true;
		if (key === "files" && !checked) next.sourceControl = false;
		change(devicePermissions(next));
	}
</script>

<div class="flex flex-col gap-2">
	<div class="flex flex-wrap items-center gap-2">
		<span class="mr-auto font-medium">{preset}</span>
		<Button variant="settings" {disabled} aria-pressed={preset === "Conversations only"} onclick={() => change(conversations)}>Conversations only</Button>
		<Button variant="settings" {disabled} aria-pressed={preset === "Read only"} onclick={() => change(readOnly)}>Read only</Button>
		<Button variant="settings" {disabled} aria-pressed={preset === "Standard"} onclick={() => change(standard)}>Standard</Button>
		<Button variant="settings" {disabled} aria-pressed={preset === "Admin"} onclick={() => change(admin)}>Admin</Button>
	</div>
	{#if current.manageAccess}
		<p class="text-warning">Admins can invite devices and change or revoke access for other devices, including other Admins. Removing any permission also removes Admin access.</p>
	{:else}
		<p class="text-text-secondary">Choose Admin to include Standard permissions and manage invitations and device access.</p>
	{/if}
	{#each groups as group}
		{@const all = group.options.every(([key]) => current[key])}
		<label class="flex items-center gap-2">
			<Checkbox {disabled} checked={all} indeterminate={!all && group.options.some(([key]) => current[key])} onchange={() => {
				const next = { ...current };
				for (const [key] of group.options) next[key] = !all;
				change(devicePermissions(next));
			}}/>
			{inviting ? "Allow " + group.name.toLowerCase() : group.name}
		</label>
	{/each}
	<details>
		<summary class="cursor-pointer text-text-secondary">Customize permissions</summary>
		<div class="mt-2 grid gap-2 pl-2 md:grid-cols-2">
			{#each groups as group}
				<div class="grid content-start gap-2">
				{#each group.options as [key, label]}
					<label class="flex items-center gap-2">
						<Checkbox {disabled} checked={current[key]} onchange={() => toggle(key, !current[key])}/>
						{label}
					</label>
				{/each}
				</div>
			{/each}
		</div>
	</details>
	{#if current.interactive || current.terminalWrite || current.maintenance}
		<p class="text-warning">Tasks, shells or server controls can run code as your user, including reading and changing files.</p>
	{:else if current.files || current.terminalRead || current.diagnostics}
		<p class="text-text-dimmer">Read access can expose private files, shell output or usage.</p>
	{/if}
</div>
