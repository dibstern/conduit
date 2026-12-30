<script lang="ts">
	import type { EnvironmentRights } from "../../../contracts/environment.js";
	import {
		formatEnrollFrom,
		type PoolWorkerState,
		type WorkerPool,
		type WorkerPoolAction,
	} from "../../../contracts/worker-pool.js";
	import { machines } from "../../transport/environments.svelte.js";
	import { connectWorker, manageWorkerPool, refused, workerPool } from "../../transport/worker-pool.svelte.js";
	import { WsRpcError } from "../../transport/ws-rpc.js";
	import Button from "../ui/Button.svelte";
	import TextInput from "../ui/TextInput.svelte";
	import DevicePermissions from "./DevicePermissions.svelte";

	let source = $state("");
	let review = $state.raw<WorkerPool["preview"]>();
	let rights = $state.raw<EnvironmentRights>({ interactive: false, administrative: false });
	let error = $state("");
	let busy = $state(false);
	const authority = $derived(workerPool.view?.authority);
	const pool = $derived(workerPool.view?.pool);
	const setup = $derived(authority && pool ? `--enroll-from '${formatEnrollFrom({ ...authority, rights: pool.rights })}'` : "");

	async function run(work: () => Promise<unknown>) {
		busy = true;
		error = "";
		try {
			await work();
		} catch (cause) {
			error = cause instanceof WsRpcError ? cause.message : "Could not reach this machine. Try again.";
		} finally {
			busy = false;
		}
	}
	const manage = (action: WorkerPoolAction) => run(async () => {
		review = (await manageWorkerPool(action)).preview;
	});

	function status(id: string, state: PoolWorkerState) {
		if (state === "outside") return "Not at an allowed address";
		if (state === "changed") return "Replaced since you approved it";
		const machine = machines.get(id);
		if (machine) return machine.status;
		return refused.get(id) ?? "Not connected";
	}
</script>

{#snippet scope(origins: readonly string[])}
	<p>Allowed addresses</p>
	<ul class="list-disc pl-5">
		{#each origins as origin (origin)}<li class="break-all">{origin}</li>{/each}
	</ul>
	{#if authority}
		<p class="break-all">Approved by this machine, {authority.origin}, with key {authority.key}</p>
	{/if}
{/snippet}

<section class="flex flex-col gap-3 border-t border-settings-separator pt-3" aria-labelledby="worker-pool" data-testid="worker-pool">
	<h3 id="worker-pool" class="font-medium">Worker pool</h3>
	{#if pool}
		<p class="break-all">Workers come from {pool.source}</p>
		{@render scope(pool.origins)}
		<details>
			<summary class="cursor-pointer text-text-secondary">Most access this browser can get</summary>
			<div class="mt-2"><DevicePermissions rights={pool.rights} disabled change={() => {}}/></div>
		</details>
		<p>Start each worker with this option once. The worker then accepts browsers that this machine vouches for, up to this access.</p>
		<TextInput aria-label="Worker setup" value={setup} readonly onfocus={(event) => event.currentTarget.select()}/>
		<Button variant="settings" onclick={() => navigator.clipboard.writeText(setup).catch(() => error = "Select and copy the option manually.")}>Copy worker setup</Button>
		{#if pool.error}<p role="alert">{pool.error} Workers you already have stay connected.</p>{/if}
		<ul class="flex flex-col gap-3" aria-label="Workers">
			{#each pool.workers as { state, ...worker } (worker.environmentId)}
				{@const id = worker.environmentId}
				{@const machine = machines.get(id)}
				<li class="flex flex-col gap-2" data-testid="pool-worker" data-environment={id}>
					<p><span class="font-medium">{worker.name}</span> · {status(id, state)}</p>
					<p class="break-all text-text-secondary">{worker.origin} · {worker.workerId} · {id}</p>
					{#if state === "changed"}
						<Button variant="settings" disabled={busy} onclick={() => manage({ kind: "approveWorker", worker })}>Approve replacement</Button>
					{:else if state === "approved" && (!machine || machine.phase === "Revoked")}
						<Button variant="settings" disabled={busy} onclick={() => run(() => connectWorker(id))}>Connect</Button>
					{/if}
				</li>
			{:else}
				{#if !pool.error}<li>No workers yet.</li>{/if}
			{/each}
		</ul>
		<Button variant="settings" tone="error" disabled={busy} onclick={() => manage({ kind: "remove" })}>Remove worker pool</Button>
	{:else if authority}
		<p>Approve a list of private workers once, and this app adds each one as it starts. The list is a file on this machine.</p>
		<TextInput aria-label="Inventory file" placeholder="/etc/conduit/workers.json" bind:value={source} oninput={() => review = undefined} autocomplete="off"/>
		<Button variant="settings" disabled={busy || !source.trim()} onclick={() => manage({ kind: "preview", source: source.trim() })}>Check file</Button>
		{#if review}
			{@const { source, origins, workers } = review}
			<p class="break-all">{workers.length} {workers.length === 1 ? "worker" : "workers"} in {source}</p>
			{@render scope(origins)}
			<p>Any worker the file lists at these addresses can join later without asking you again. Each must also accept this machine's key.</p>
			<p class="font-medium">Most access this browser can get</p>
			<DevicePermissions {rights} disabled={busy} change={(next) => rights = next}/>
			<Button variant="settings" disabled={busy} onclick={() => manage({ kind: "approve", source, origins, rights })}>Approve worker pool</Button>
		{/if}
	{:else}
		<p>Open this machine's private Serve address with PIN access enabled to use a worker pool.</p>
	{/if}
	{#if error}<p role="alert">{error}</p>{/if}
</section>
