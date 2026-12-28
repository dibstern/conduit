<script lang="ts">
	import { useSettings } from "../../stores/settings-target.svelte.js";
	const target = useSettings();
	const { daemonSettings, rpc } = target;
	import { failureLine } from "../../transport/rpc-errors.js";
	import SettingsGroup from "../ui/SettingsGroup.svelte";
	import SettingsRow from "../ui/SettingsRow.svelte";

	const on = $derived(daemonSettings.settings?.sessionTools ?? false);
	let saving = $state(false);
	let error = $state<string | null>(null);

	async function toggle(): Promise<void> {
		if (saving) return;
		saving = true;
		error = null;
		try {
			await rpc("SetSessionTools", { enabled: !on });
		} catch (cause) {
			error = failureLine(cause, "Could not change session tools. Try again.");
		} finally {
			saving = false;
		}
	}
</script>

<SettingsGroup id="server-session-tools" title="Session tools" testId="server-session-tools-settings">
	<SettingsRow
		label="Session tools"
		icon="workflow"
		ariaLabel="Toggle session tools"
		description="Agents can launch, read and drive other sessions, up to their own permission mode."
		checked={on}
		disabled={daemonSettings.settings === null || saving}
		onchange={() => void toggle()}
	/>
	{#if error}<p data-testid="server-session-tools-error" role="alert" class="px-3 py-2 text-[12px] text-error">{error}</p>{/if}
</SettingsGroup>
