<script lang="ts">
	import MachineProjects from "../project/MachineProjects.svelte";
	import { onMount } from "svelte";
	import type {
		EnvironmentAction,
		EnvironmentManagement,
		EnvironmentRights,
	} from "../../../contracts/environment.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import {
		machines,
		proposeInvitation,
		pairing,
	} from "../../transport/environments.svelte.js";
	import { invitationLink, serveOrigin } from "../../transport/pairing.js";
	import Button from "../ui/Button.svelte";
	import Checkbox from "../ui/Checkbox.svelte";
	import SettingsGroup from "../ui/SettingsGroup.svelte";
	import TextInput from "../ui/TextInput.svelte";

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
	async function manage(action: EnvironmentAction) {
		busy = true;
		error = "";
		invite = "";
		try {
			const result = await rpc("ManageEnvironment", { action });
			devices = result.grants;
			if (action.kind === "invite" && result.invitation && result.origin) {
				invite = invitationLink(action.origin, {
					origin: result.origin,
					environmentId: result.environmentId,
					invitation: result.invitation,
				});
				rights = { interactive: false, administrative: false };
			}
		} catch {
			error =
				"Open this machine’s private Serve address with PIN access enabled to manage devices.";
		} finally {
			busy = false;
		}
	}
	onMount(() => {
		void manage({ kind: "list" });
	});
</script>

<SettingsGroup title="Paired machines" id="paired-machines">
	<div class="flex flex-col gap-3 p-3 text-sm">
		{#each machines.values() as machine (machine)}
			<div class="flex flex-col gap-2">
				<p class="break-all">{machine.profile.origin} · {machine.phase}</p>
				<TextInput aria-label="Machine name" value={names[machine.id]??machine.profile.name} oninput={(event)=>names[machine.id]=event.currentTarget.value} maxlength={80}/>
				<div class="flex flex-wrap gap-2">
					<Button variant="settings" onclick={()=>machine.rename(names[machine.id]??machine.profile.name)}>Rename machine</Button>
					<Button variant="settings" tone="error" onclick={()=>{forgotten=machine.profile.origin;machine.forget();}}>Forget machine</Button>
				</div>
				{#if machine.phase === "Online" && machine.rights?.administrative}
					<MachineProjects {machine} />
				{/if}
			</div>
		{/each}
		{#if forgotten}<p role="status">Removed from this browser. Revoke access on {forgotten} to retire its device grant.</p>{/if}
		<TextInput aria-label="Paste invitation" placeholder="Paste invitation from another machine" bind:value={paste} autocomplete="off"/>
		<Button variant="settings" disabled={!paste} onclick={()=>{proposeInvitation(paste);paste="";}}>Add machine</Button>
		{#if pairing.error&&!pairing.pending}<p role="alert">{pairing.error}</p>{/if}
	</div>
</SettingsGroup>
<SettingsGroup title="Access to this machine" id="environment-access">
	<div class="flex flex-col gap-3 p-3 text-sm">
		<p>Invite a browser on your tailnet. Enter the exact HTTPS address where that browser opens Conduit, including its port.</p>
		<TextInput type="url" aria-label="App origin" placeholder="https://machine.tailnet.ts.net:2633" bind:value={destination} oninput={()=>invite=""}/>
		<p>Read access includes private conversations. Interactive access can execute code as your user. Administrative access can change this machine’s settings.</p>
		<label class="flex items-center gap-2"><Checkbox checked={rights.interactive} onchange={()=>rights={...rights,interactive:!rights.interactive}}/>Allow interactive access</label>
		<label class="flex items-center gap-2"><Checkbox checked={rights.administrative} onchange={()=>rights={...rights,administrative:!rights.administrative}}/>Allow administrative access</label>
		<Button variant="settings" disabled={busy||!serveOrigin(destination)||destination===location.origin} onclick={()=>manage({kind:"invite",origin:destination,rights})}>Create invitation</Button>
		{#if invite}
			<p>Open this private link once in the invited browser within five minutes.</p>
			<TextInput aria-label="Invitation link" value={invite} readonly onfocus={event=>event.currentTarget.select()}/>
			<Button variant="settings" onclick={()=>navigator.clipboard.writeText(invite).catch(()=>error="Select and copy the link manually.")}>Copy invitation</Button>
		{/if}
		{#if error}<p role="alert">{error}</p>{/if}
		<Button variant="settings" disabled={busy} onclick={()=>manage({kind:"list"})}>Refresh devices</Button>
		{#each devices as device (device.grantId)}
			{@const grantId=device.grantId}
			<div class="flex flex-col gap-2">
				<p class="break-all">{device.origin} · {grantId.slice(0,8)}</p>
				<label class="flex items-center gap-2"><Checkbox disabled={busy} checked={device.rights.interactive} onchange={()=>manage({kind:"change",grantId,rights:{...device.rights,interactive:!device.rights.interactive}})}/>Interactive access</label>
				<label class="flex items-center gap-2"><Checkbox disabled={busy} checked={device.rights.administrative} onchange={()=>manage({kind:"change",grantId,rights:{...device.rights,administrative:!device.rights.administrative}})}/>Administrative access</label>
				<Button variant="settings" tone="error" disabled={busy} onclick={()=>manage({kind:"revoke",grantId})}>Revoke device</Button>
			</div>
		{/each}
	</div>
</SettingsGroup>
