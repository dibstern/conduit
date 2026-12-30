<script lang="ts">
	import DevicePermissions from "./DevicePermissions.svelte";
	import MachineProjects from "../project/MachineProjects.svelte";
	import { onMount } from "svelte";
	import {
		type EnvironmentAction,
		type EnvironmentManagement,
		type EnvironmentRights,
		serveOrigin,
	} from "../../../contracts/environment.js";
	import { useSettings } from "../../stores/settings-target.svelte.js";
	import { machines, proposeInvitation, pairing } from "../../transport/environments.svelte.js";
	import { invitationLink } from "../../transport/pairing.js";
	import { forgetMachine } from "../../transport/worker-pool.svelte.js";
	import Button from "../ui/Button.svelte";
	import Checkbox from "../ui/Checkbox.svelte";
	import WorkerPoolSettings from "./WorkerPoolSettings.svelte";
	import SettingsGroup from "../ui/SettingsGroup.svelte";
	import TextInput from "../ui/TextInput.svelte";

	const { rpc, machine: target } = useSettings();
	const hostOrigin = $derived(target?.profile.origin ?? location.origin);
	let restrict = $state(false);
	let destination = $state("");
	let invite = $state("");
	let paste = $state("");
	let error = $state("");
	let forgotten = $state("");
	let busy = $state(false);
	let names = $state<Record<string, string>>({});
	let rights = $state<EnvironmentRights>({
		interactive: false,
		administrative: false,
	});
	let devices = $state.raw<EnvironmentManagement["grants"]>([]);
	let enrollFrom = $state<string>();
	async function manage(action: EnvironmentAction) {
		busy = true;
		error = "";
		invite = "";
		try {
			const result = await rpc("ManageEnvironment", { action });
			devices = result.grants;
			enrollFrom = result.enrollFrom;
			if (action.kind === "invite" && result.invitation && result.origin) {
				invite = invitationLink(action.origin, {
					origin: result.origin,
					environmentId: result.environmentId,
					invitation: result.invitation,
				});
			}
		} catch {
			error = target ? "Could not manage devices. Check your Admin access and refresh devices." : "Open this machine’s private Serve address with PIN access enabled to manage devices.";
		} finally {
			busy = false;
		}
	}
	onMount(() => {
		void manage({ kind: "list" });
	});
</script>

{#if !target}
<SettingsGroup title="Paired machines" id="paired-machines">
	<div class="flex flex-col gap-3 p-3 text-sm">
		{#each machines.values() as machine (machine)}
			<div class="flex flex-col gap-2">
				<p class="break-all">{machine.profile.origin} · {machine.status}</p>
				<TextInput aria-label="Machine name" value={names[machine.id]??machine.profile.name} oninput={(event)=>names[machine.id]=event.currentTarget.value} maxlength={80}/>
				<div class="flex flex-wrap gap-2">
					<Button variant="settings" onclick={()=>machine.rename(names[machine.id]??machine.profile.name)}>Rename machine</Button>
					<Button variant="settings" tone="error" onclick={()=>{forgotten=machine.profile.origin;forgetMachine(machine);}}>Forget machine</Button>
				</div>
				{#if machine.phase === "Online" && machine.rights?.projects}
					<MachineProjects {machine} />
				{/if}
			</div>
		{/each}
		{#if forgotten}<p role="status">Removed from this browser. Revoke access on {forgotten} to retire its device grant.</p>{/if}
		<TextInput aria-label="Paste invitation" placeholder="Paste invitation from another machine" bind:value={paste} autocomplete="off"/>
		<Button variant="settings" disabled={!paste} onclick={()=>{proposeInvitation(paste.trim());paste="";}}>Add machine</Button>
		{#if pairing.error&&!pairing.pending}<p role="alert">{pairing.error}</p>{/if}
		<WorkerPoolSettings/>
	</div>
</SettingsGroup>
{/if}
<SettingsGroup title={target ? `Access to ${target.profile.name}` : "Access to this machine"} id="environment-access">
	<div class="flex flex-col gap-3 p-3 text-sm">
		<p>Copy a one-use link into Paired machines on your other computer. The first browser to redeem it on this tailnet gets access, including private conversations.</p>
		{#if enrollFrom}<p>Browsers signed in to {enrollFrom} can add this machine without an invitation. To stop that, run <code>conduit serve --enroll-from off</code>.</p>{/if}
		<DevicePermissions {rights} inviting disabled={busy} change={(next) => { rights = next; invite = ""; }}/>
		<label class="flex items-center gap-2"><Checkbox disabled={busy} checked={restrict} onchange={() => { restrict = !restrict; invite = ""; }}/>Restrict to one app</label>
		{#if restrict}
			<TextInput type="url" aria-label="App origin" placeholder="https://machine.tailnet.ts.net:2633" bind:value={destination} oninput={()=>invite=""}/>
		{/if}
		<Button variant="settings" disabled={busy || (restrict && (!serveOrigin(destination) || destination === hostOrigin))} onclick={() => manage({kind:"invite", ...(restrict ? {origin:destination} : {}), rights})}>Create invitation</Button>
		{#if invite}
			<p>{restrict ? "Open this link in the selected app" : "Paste this link into the other app"} within five minutes. Keep it private.</p>
			<TextInput aria-label="Invitation link" value={invite} readonly onfocus={event=>event.currentTarget.select()}/>
			<Button variant="settings" onclick={()=>navigator.clipboard.writeText(invite).catch(()=>error="Select and copy the link manually.")}>Copy invitation</Button>
		{/if}
		{#if error}<p role="alert">{error}</p>{/if}
		<Button variant="settings" disabled={busy} onclick={()=>manage({kind:"list"})}>Refresh devices</Button>
		{#each devices as device (device.grantId)}
			{@const grantId=device.grantId}
			<div class="flex flex-col gap-2">
				<p class="break-all">{device.origin} · {grantId.slice(0,8)}</p>
				{#if grantId === target?.profile.grantId}
					<p>This device</p>
				{:else}
				<DevicePermissions rights={device.rights} disabled={busy} change={(rights) => manage({kind:"change",grantId,rights})}/>
				<Button variant="settings" tone="error" disabled={busy} onclick={()=>manage({kind:"revoke",grantId})}>Revoke device</Button>
				{/if}
			</div>
		{/each}
	</div>
</SettingsGroup>
