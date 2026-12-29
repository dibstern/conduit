<script lang="ts">
	import { useSettings } from "../../stores/settings-target.svelte.js";
	const target = useSettings();
	const {
		rpc,
		server: { refreshServerStatus, serverStatus },
	} = target;
	import EnvironmentSettings from "./EnvironmentSettings.svelte";
	import { serveOrigin } from "../../../contracts/environment.js";
	import { failureLine } from "../../transport/rpc-errors.js";
	import SettingsGroup from "../ui/SettingsGroup.svelte";
	import SettingsRow from "../ui/SettingsRow.svelte";

	const status = $derived(serverStatus.status);
	const available = $derived(status?.tailscaleServeAvailable === true);
	const caption = $derived.by(() => {
		if (!status) return serverStatus.error ? "Could not load Tailscale status." : "Loading Tailscale status…";
		if (!available) return "Not available on this computer";
		const serve = status.tailscaleServe;
		return serve && "url" in serve ? serve.url : "";
	});
	const external = $derived.by(() => {
		if (!status?.externalServe) return;
		const serve = status.tailscaleServe;
		return serve && "url" in serve
			? { description: serve.url, tone: "neutral" as const }
			: { description: `Remote access is off. ${serve?.error ?? "Checking the mapping…"}`, tone: "error" as const };
	});
	const managed = $derived(status?.externalServe !== undefined);
	// The system service changes Serve on its own, and the server sends no event for it.
	$effect(() => {
		if (!managed) return;
		const timer = setInterval(() => void refreshServerStatus(), 5000);
		return () => clearInterval(timer);
	});
	let saving = $state(false);
	let error = $state<string | null>(null);

	async function toggleTailscaleServe(): Promise<void> {
		if (!status || !available || saving) return;
		if (
			target.machine &&
			status.tailscaleServeEnabled &&
			!window.confirm("Disabling Serve disconnects this machine. Continue?")
		)
			return;
		saving = true;
		error = null;
		try {
			await rpc("SetTailscaleServe", { enabled: !status.tailscaleServeEnabled });
			await refreshServerStatus();
			if (serverStatus.error) error = "Could not save Tailscale Serve. Try again.";
		} catch (cause) {
			error = failureLine(cause, "Could not save Tailscale Serve. Try again.");
		} finally {
			saving = false;
		}
	}
</script>

<SettingsGroup id="server-access" title="Access" testId="server-access-settings">
	{#if external}
	<SettingsRow
		label="Tailscale Serve"
		icon="globe"
		testId="external-serve"
		description={external.description}
		descriptionMono={external.tone === "neutral"}
		descriptionTone={external.tone}
	>
		{#snippet detail()}
			<span class="mt-px block text-[12px] leading-[1.4] text-text-dimmer">Managed by a system service. Conduit reads its status and never changes Serve.</span>
		{/snippet}
	</SettingsRow>
	{:else}
	<SettingsRow
		label="Tailscale Serve"
		icon="globe"
		ariaLabel="Toggle Tailscale Serve"
		checked={status?.tailscaleServeEnabled ?? false}
		disabled={!available || saving}
		description={caption}
		descriptionMono={available && Boolean(caption)}
		onchange={() => void toggleTailscaleServe()}
	/>
	{/if}
	{#if error}<p data-testid="server-tailscale-error" role="alert" class="px-3 py-2 text-[12px] text-error">{error}</p>{/if}
</SettingsGroup>
{#if target.machine ? target.machine.rights?.manageAccess : typeof location !== "undefined" && serveOrigin(location.origin)}
	<EnvironmentSettings/>
{/if}
