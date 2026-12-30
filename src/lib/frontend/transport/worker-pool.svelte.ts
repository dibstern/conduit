// Keeps this browser's paired machines in step with the worker pool the owner approved on the
// machine that served this page. That machine owns the approval; this file only acts on it.
import { SvelteMap } from "svelte/reactivity";
import { serveOrigin } from "../../contracts/environment.js";
import type {
	PoolWorker,
	WorkerPool,
	WorkerPoolAction,
} from "../../contracts/worker-pool.js";
import {
	addMachine,
	isPaired,
	type Machine,
	machines,
} from "./environments.svelte.js";
import { enroll } from "./pairing.js";
import { rpc } from "./ws-rpc-client.js";

type Pool = NonNullable<WorkerPool["pool"]>;
/** Holds the pool id, so approving a pool again starts afresh. */
const skipKey = (id: string) => `conduit.worker.skip.${id}`;

export const workerPool = $state<{ view: WorkerPool | undefined }>({
	view: undefined,
});
/** Why a worker turned this browser away. It isn't asked again until the user chooses Connect. */
export const refused = new SvelteMap<string, string>();
const refusals: Partial<Record<string, string>> = {
	Revoked: "It refused this browser.",
	Incompatible: "Its identity or version doesn't match. No access was sent.",
};
let lifetime = AbortSignal.abort();

export async function manageWorkerPool(action: WorkerPoolAction) {
	const { grant, ...view } = await rpc("ManageWorkerPool", { action });
	if (view.pool?.id !== workerPool.view?.pool?.id) refused.clear();
	workerPool.view = view;
	if (!lifetime.aborted) {
		leave(view.pool);
		join(view.pool);
	}
	return { ...view, grant };
}

const approved = (pool: Pool | null | undefined, id: string) =>
	pool?.workers.find(
		(worker) => worker.environmentId === id && worker.state === "approved",
	);

function stays(pool: Pool | null, machine: Machine) {
	const { pool: owner, origin } = machine.profile;
	if (!owner) return true;
	if (pool?.id !== owner) return false;
	// An unreadable file says nothing about who left.
	return Boolean(pool.error) || approved(pool, machine.id)?.origin === origin;
}

function leave(pool: Pool | null) {
	for (const machine of [...machines.values()])
		if (!stays(pool, machine)) machine.forget();
}

function join(pool: Pool | null) {
	for (const worker of pool?.workers ?? [])
		if (wanted(worker))
			void navigator.locks
				.request(
					`conduit.enroll.${worker.environmentId}`,
					{ ifAvailable: true },
					(lock) => (lock ? add(worker) : undefined),
				)
				// A worker that is asleep or out of reach is tried again on the next check.
				.catch(() => {});
}

/** Read again after every wait, because the owner or another tab may have moved on. */
function wanted({ environmentId, origin }: PoolWorker) {
	const pool = workerPool.view?.pool;
	return (
		pool &&
		approved(pool, environmentId)?.origin === origin &&
		!isPaired(environmentId) &&
		!refused.has(environmentId) &&
		localStorage.getItem(skipKey(environmentId)) !== pool.id
	);
}

async function add(worker: PoolWorker) {
	const pool = workerPool.view?.pool;
	if (!pool || !wanted(worker)) return;
	const { environmentId, origin, name } = worker;
	const signal = AbortSignal.any([lifetime, AbortSignal.timeout(10_000)]);
	try {
		const device = await enroll(
			{ environmentId, origin },
			location.origin,
			signal,
			async (challenge) => {
				const { grant } = await rpc("ManageWorkerPool", {
					action: { kind: "enroll", environmentId, challenge },
				});
				return grant;
			},
		);
		if (signal.aborted || !wanted(worker)) return;
		addMachine(
			{ environmentId, origin, name, grantId: device.grantId, pool: pool.id },
			device.credential,
		);
	} catch (cause) {
		const reason = cause instanceof DOMException && refusals[cause.name];
		if (reason) refused.set(environmentId, reason);
	}
}

/** A pool machine stays away until the user connects it again. */
export function forgetMachine(machine: Machine) {
	const { pool } = machine.profile;
	if (pool) localStorage.setItem(skipKey(machine.id), pool);
	machine.forget();
}

export async function connectWorker(id: string) {
	localStorage.removeItem(skipKey(id));
	refused.delete(id);
	const machine = machines.get(id);
	if (machine?.phase === "Revoked") machine.forget();
	await manageWorkerPool({ kind: "list" });
}

export function watchWorkerPool() {
	if (!serveOrigin(location.origin)) return;
	const running = new AbortController();
	lifetime = running.signal;
	const check = () => {
		// Fails while signed out or disconnected. Machines already paired stay as they are.
		if (document.visibilityState === "visible")
			void manageWorkerPool({ kind: "list" }).catch(() => {});
	};
	check();
	const timer = setInterval(check, 30_000);
	document.addEventListener("visibilitychange", check, {
		signal: lifetime,
	});
	return () => {
		clearInterval(timer);
		running.abort();
	};
}
