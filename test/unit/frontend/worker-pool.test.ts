// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://hub.test.ts.net/"}
//
// How a browser could act wrongly on the pool the owner approved:
// - contact a worker the owner hasn't approved, or one at an address not approved for it
// - keep a machine after its worker left the pool, moved, or the pool was removed
// - drop machines because the inventory couldn't be read, or drop one the user paired by hand
// - save a device after the owner withdrew approval or the page went away mid-enrollment
// - keep asking a worker that refused, or treat one that is only asleep as if it had refused
// - bring back a worker the user removed, or refuse to when the user or a new approval asks
// - call a sleeping worker's old sessions current
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
	PoolWorkerState,
	WorkerPool,
	WorkerPoolAction,
} from "../../../src/lib/contracts/worker-pool.js";
import {
	addMachine,
	isPaired,
	machines,
} from "../../../src/lib/frontend/transport/environments.svelte.js";
import {
	connectWorker,
	forgetMachine,
	manageWorkerPool,
	refused,
	watchWorkerPool,
} from "../../../src/lib/frontend/transport/worker-pool.svelte.js";
import { WS_PROTOCOL_VERSION } from "../../../src/lib/shared-types.js";

const hub = vi.hoisted(() => ({
	reply: (_action: unknown): unknown => undefined,
}));
vi.mock(
	import("../../../src/lib/frontend/transport/ws-rpc-client.js"),
	async (original) => ({
		...(await original()),
		rpc: (async (_name: string, { action }: { action: unknown }) =>
			hub.reply(action)) as never,
	}),
);

const id = "dca3c174-ed32-4758-bffa-1c6b0be6c246";
const origin = "https://worker.test.ts.net";
const rights = { interactive: false, administrative: false };
const list = { kind: "list" } as const;
type Pool = NonNullable<WorkerPool["pool"]>;
const poolOf = (
	state: PoolWorkerState = "approved",
	change: Partial<Pool> = {},
): Pool => ({
	id: "pool",
	source: "/pool.json",
	origins: [origin],
	rights,
	workers: [
		{ workerId: "w", environmentId: id, name: "Worker", origin, state },
	],
	...change,
});
let pool: Pool | null;
let enrolling: Promise<unknown>[] = [];
let stop: (() => void) | undefined;
const worker = vi.fn<(path: string) => Response>();
const answers = (path: string) => {
	const descriptor = {
		environmentId: id,
		protocolVersion: WS_PROTOCOL_VERSION,
	};
	if (path === "enroll")
		return Response.json({ ...descriptor, challenge: "raw" });
	if (path === "exchange")
		return Response.json({
			...descriptor,
			grantId: crypto.randomUUID(),
			version: 1,
			origin: location.origin,
			rights,
			expiresAt: Date.now() + 60_000,
			credential: "secret",
		});
	// The machine itself stays out of reach. Only enrollment is under test.
	return new Response(null, { status: 503 });
};
const asked = () => worker.mock.calls.filter(([path]) => path === "enroll");
async function check() {
	await manageWorkerPool(list);
	await Promise.all(enrolling);
}

beforeEach(async () => {
	pool = null;
	enrolling = [];
	hub.reply = (action) =>
		(action as WorkerPoolAction).kind === "enroll"
			? { grant: "signed" }
			: { authority: { origin: location.origin, key: "k" }, pool };
	worker.mockReset().mockImplementation(answers);
	vi.stubGlobal("fetch", async (url: string) =>
		worker(url.replace(`${origin}/environment/`, "")),
	);
	Object.defineProperty(navigator, "locks", {
		configurable: true,
		value: {
			request: (_name: string, _options: object, run: (lock: object) => void) =>
				enrolling[enrolling.push(Promise.resolve(run({}))) - 1],
		},
	});
	stop = watchWorkerPool();
	await check();
});
afterEach(() => {
	stop?.();
	for (const machine of [...machines.values()]) machine.forget();
	localStorage.clear();
	vi.unstubAllGlobals();
});

it("contacts and adds only an approved worker", async () => {
	for (const state of ["outside", "changed"] as const) {
		pool = poolOf(state);
		await check();
	}
	expect(worker).not.toHaveBeenCalled();
	pool = poolOf();
	await check();
	expect(machines.get(id)?.profile).toMatchObject({ origin, pool: "pool" });
	await check();
	expect(asked()).toHaveLength(1);
});

it("drops a machine its pool no longer vouches for, and no other", async () => {
	const elsewhere = poolOf().workers.map((entry) => ({
		...entry,
		origin: "https://moved.test.ts.net",
		state: "changed" as const,
	}));
	for (const next of [
		null,
		poolOf("approved", { workers: [] }),
		poolOf("approved", { workers: elsewhere }),
		poolOf("outside", { id: "another" }),
	]) {
		pool = poolOf();
		await check();
		expect(isPaired(id)).toBe(true);
		pool = next;
		await check();
		expect(isPaired(id)).toBe(false);
		expect(JSON.stringify({ ...localStorage })).not.toContain("secret");
	}
	addMachine(
		{
			environmentId: id,
			origin,
			name: "By hand",
			grantId: crypto.randomUUID(),
		},
		"mine",
	);
	pool = null;
	await check();
	expect(isPaired(id)).toBe(true);
});

it("keeps its machines while the inventory can't be read", async () => {
	pool = poolOf();
	await check();
	pool = poolOf("approved", { workers: [], error: "unreadable" });
	await check();
	expect(isPaired(id)).toBe(true);
});

it("saves nothing once approval or the page has gone", async () => {
	pool = poolOf();
	const during = (change: () => unknown) =>
		worker.mockImplementation((path) => {
			if (path === "exchange") change();
			return answers(path);
		});
	let withdrawn: Promise<unknown> | undefined;
	hub.reply = (action) => {
		if ((action as WorkerPoolAction).kind !== "enroll")
			return { authority: { origin: location.origin, key: "k" }, pool };
		// The owner removes the pool after signing, before the worker answers.
		pool = null;
		withdrawn = manageWorkerPool(list);
		return withdrawn.then(() => ({ grant: "signed" }));
	};
	await check();
	await withdrawn;
	expect(isPaired(id)).toBe(false);

	hub.reply = (action) =>
		(action as WorkerPoolAction).kind === "enroll"
			? { grant: "signed" }
			: { authority: { origin: location.origin, key: "k" }, pool };
	pool = poolOf();
	during(() => stop?.());
	await check();
	expect(isPaired(id)).toBe(false);
});

it("asks a refusing worker again only when the user does", async () => {
	pool = poolOf();
	worker.mockImplementation(() => new Response(null, { status: 503 }));
	await check();
	expect(refused.size).toBe(0);
	for (const [answer, reason] of [
		[() => new Response(null, { status: 403 }), "refused this browser"],
		[
			() => Response.json({ environmentId: crypto.randomUUID() }),
			"identity or version",
		],
	] as const) {
		worker.mockReset().mockImplementation(answer);
		await connectWorker(id);
		await Promise.all(enrolling);
		expect(refused.get(id)).toContain(reason);
		await check();
		expect(asked()).toHaveLength(1);
	}
	worker.mockImplementation(answers);
	await connectWorker(id);
	await Promise.all(enrolling);
	expect(isPaired(id)).toBe(true);
	// A paired worker that later revokes this browser is replaced on request, not on its own.
	const machine = machines.get(id);
	if (machine) machine.phase = "Revoked";
	await check();
	expect(machines.get(id)).toBe(machine);
	await connectWorker(id);
	await Promise.all(enrolling);
	expect(machines.get(id)?.phase).not.toBe("Revoked");
});

it("leaves a worker the user removed away until it is asked for again", async () => {
	pool = poolOf();
	const remove = async () => {
		await check();
		const machine = machines.get(id);
		if (!machine) throw new Error("The worker did not join.");
		forgetMachine(machine);
		await check();
	};
	await remove();
	expect(isPaired(id)).toBe(false);
	await connectWorker(id);
	await Promise.all(enrolling);
	expect(isPaired(id)).toBe(true);
	await remove();
	pool = poolOf("approved", { id: "approved again" });
	await check();
	expect(isPaired(id)).toBe(true);
});

it("says how old a sleeping worker's sessions are", async () => {
	localStorage.setItem(`conduit.seen.${id}`, String(Date.now() - 5 * 60_000));
	pool = poolOf();
	await check();
	const machine = machines.get(id);
	expect(machine?.status).toMatch(/^(Offline|Connecting), last seen 5m ago$/);
	if (machine) machine.phase = "Online";
	expect(machine?.status).toBe("Online");
	machine?.forget();
	expect(localStorage.getItem(`conduit.seen.${id}`)).toBeNull();
});
