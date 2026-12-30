import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	Context,
	Data,
	Effect,
	Layer,
	Result,
	Schema,
	Semaphore,
} from "effect";
import {
	devicePermissions,
	EnvironmentRights,
} from "../../../contracts/environment.js";
import {
	matchesOrigin,
	PoolWorker,
	type PoolWorkerState,
	WorkerInventory,
	type WorkerPool,
	type WorkerPoolAction,
} from "../../../contracts/worker-pool.js";
import {
	newSigningKey,
	SigningKey,
	signGrant,
} from "../../../server/enrollment.js";
import { readTrusted, UntrustedFile } from "../Layers/trusted-file.js";

export class WorkerPoolRefused extends Data.TaggedError("WorkerPoolRefused")<{
	readonly message: string;
}> {}

/** The signed-in browser asking, and the machine it asks. */
export interface PoolCaller {
	readonly origin: string;
	readonly environmentId: string;
	readonly browser: string;
}

export class WorkerPoolTag extends Context.Service<
	WorkerPoolTag,
	{
		readonly manage: (
			action: WorkerPoolAction,
			caller: PoolCaller,
		) => Effect.Effect<WorkerPool, WorkerPoolRefused>;
	}
>()("WorkerPool") {}

const { name: _name, ...identity } = PoolWorker.fields;
const identityKeys = ["workerId", "environmentId", "origin"] as const;
const Identity = Schema.Struct(identity);
type Identity = typeof Identity.Type;

const Pool = Schema.Struct({
	id: Schema.String,
	source: Schema.String,
	origins: WorkerInventory.fields.origins,
	rights: EnvironmentRights,
	/**
	 * Every identity seen while it was allowed, latest approval first. Reusing
	 * part of one, even one since replaced, needs a fresh approval.
	 */
	known: Schema.Array(Identity),
});
type Pool = typeof Pool.Type;
const Stored = Schema.Struct({
	/** Outlives the pool, because workers are configured with it. */
	key: SigningKey,
	pool: Schema.optional(Pool),
});
type Stored = typeof Stored.Type;

const refuse = (message: string) => new WorkerPoolRefused({ message });

const readInventory = (source: string) =>
	Effect.tryPromise({
		try: () => readTrusted(source, "inventory file"),
		catch: (cause) =>
			refuse(
				cause instanceof UntrustedFile
					? cause.message
					: "Conduit can't read the inventory file.",
			),
	}).pipe(
		Effect.flatMap((text) =>
			Schema.decodeUnknownEffect(Schema.fromJsonString(WorkerInventory))(
				text,
			).pipe(
				Effect.mapError(() =>
					refuse("The inventory file isn't in the expected format."),
				),
			),
		),
	);

const identityOf = ({ workerId, environmentId, origin }: Identity) => ({
	workerId,
	environmentId,
	origin,
});
const overlaps = (a: Identity, b: Identity) =>
	identityKeys.some((key) => a[key] === b[key]);

function classify(pool: Pool, worker: PoolWorker): PoolWorkerState {
	if (!pool.origins.some((pattern) => matchesOrigin(pattern, worker.origin)))
		return "outside";
	const own = identityOf(worker);
	const latest = pool.known.find((known) => overlaps(known, own));
	return !latest || isDeepStrictEqual(latest, own) ? "approved" : "changed";
}

/** The pool as its source describes it now. Newly allowed identities join `known`. */
const inspect = (pool: Pool, caller: PoolCaller) =>
	Effect.gen(function* () {
		const { id, source, origins, rights } = pool;
		const summary = { id, source, origins, rights };
		const read = yield* Effect.result(readInventory(source));
		if (Result.isFailure(read))
			return {
				pool,
				view: { ...summary, error: read.failure.message, workers: [] },
			};
		const workers = read.success.workers
			.filter(
				(worker) =>
					worker.origin !== caller.origin &&
					worker.environmentId !== caller.environmentId,
			)
			.map((worker) => ({ ...worker, state: classify(pool, worker) }));
		const added = workers
			.filter(
				(worker) =>
					worker.state === "approved" &&
					!pool.known.some((known) => overlaps(known, worker)),
			)
			.map(identityOf);
		return {
			pool: { ...pool, known: [...pool.known, ...added] },
			view: { ...summary, workers },
		};
	});

const approvePool = (
	{ key, pool }: Stored,
	{ source, origins, rights }: Extract<WorkerPoolAction, { kind: "approve" }>,
) =>
	Effect.gen(function* () {
		if (pool) return yield* refuse("Remove the current pool first.");
		const inventory = yield* readInventory(source);
		if (!isDeepStrictEqual(inventory.origins, origins))
			return yield* refuse(
				"The allowed origins changed since you checked them. Check the file again.",
			);
		return {
			key,
			pool: {
				id: randomUUID(),
				source,
				origins,
				rights: devicePermissions(rights),
				known: [],
			},
		};
	});

const approveWorker = ({ key, pool }: Stored, worker: PoolWorker) =>
	Effect.gen(function* () {
		if (!pool) return yield* refuse("There is no approved pool.");
		const { workers } = yield* readInventory(pool.source);
		if (
			!workers.some((entry) => isDeepStrictEqual(entry, worker)) ||
			classify(pool, worker) !== "changed"
		)
			return yield* refuse("This machine changed again. Review it once more.");
		return {
			key,
			pool: {
				...pool,
				known: [identityOf(worker), ...pool.known],
			},
		};
	});

const apply = (
	state: Stored,
	action: WorkerPoolAction,
): Effect.Effect<Stored, WorkerPoolRefused> => {
	switch (action.kind) {
		case "approve":
			return approvePool(state, action);
		case "approveWorker":
			return approveWorker(state, action.worker);
		case "remove":
			return Effect.succeed({ key: state.key });
		default:
			return Effect.succeed(state);
	}
};

const grantFor = (
	{ key }: Stored,
	pool: WorkerPool["pool"],
	action: Extract<WorkerPoolAction, { kind: "enroll" }>,
	{ origin, browser }: PoolCaller,
) => {
	const worker = pool?.workers.find(
		({ environmentId, state }) =>
			environmentId === action.environmentId && state === "approved",
	);
	if (!pool || !worker)
		return Effect.fail(refuse("This machine isn't in the approved pool."));
	return Effect.succeed(
		signGrant(key, {
			purpose: "conduit.enroll.v1",
			environmentId: worker.environmentId,
			worker: worker.origin,
			app: origin,
			browser,
			challenge: action.challenge,
			rights: pool.rights,
		}),
	);
};

function load(file: string): Stored {
	if (!existsSync(file)) return { key: newSigningKey() };
	return Schema.decodeUnknownSync(Schema.fromJsonString(Stored))(
		readFileSync(file, "utf8"),
	);
}
function save(file: string, state: Stored) {
	const tmp = `${file}.${randomUUID()}.new`;
	writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
	renameSync(tmp, file);
}

const manage = (file: string, action: WorkerPoolAction, caller: PoolCaller) =>
	Effect.gen(function* () {
		const saved = yield* Effect.try({
			try: () => load(file),
			catch: () => refuse("Conduit can't read its saved worker pool."),
		});
		const applied = yield* apply(saved, action);
		const seen = applied.pool && (yield* inspect(applied.pool, caller));
		const state: Stored = {
			key: applied.key,
			...(seen && { pool: seen.pool }),
		};
		if (!existsSync(file) || !isDeepStrictEqual(state, saved))
			yield* Effect.try({
				try: () => save(file, state),
				catch: () => refuse("Conduit can't save the worker pool."),
			});
		const pool = seen?.view ?? null;
		return {
			authority: { origin: caller.origin, key: state.key.x },
			pool,
			...(action.kind === "preview" && {
				preview: {
					source: action.source,
					...(yield* readInventory(action.source)),
				},
			}),
			...(action.kind === "enroll" && {
				grant: yield* grantFor(state, pool, action, caller),
			}),
		};
	});

/** Sole owner of worker-pool.json: the signing key, and what the owner approved. */
export const WorkerPoolLive = (configDir: string) =>
	Layer.effect(
		WorkerPoolTag,
		Effect.map(Semaphore.make(1), (lock) => ({
			manage: (action, caller) =>
				lock.withPermits(1)(
					manage(join(configDir, "worker-pool.json"), action, caller),
				),
		})),
	);
