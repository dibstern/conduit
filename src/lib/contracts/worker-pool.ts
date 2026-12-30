import { Schema } from "effect";
import {
	devicePermissions,
	EnvironmentRights,
	serveOrigin,
} from "./environment.js";

// Contract tests build values from the patterns, which a filter alone can't guide.
const ServeOrigin = Schema.String.check(
	Schema.isPattern(/^https:\/\/[a-z\d-]+\.[a-z\d-]+\.ts\.net(:\d{1,5})?$/),
	Schema.makeFilter(serveOrigin),
);
const EnvironmentId = Schema.String.check(Schema.isUUID());
/** 32 bytes, base64url: a SHA-256 digest or a raw Ed25519 public key. */
const Bytes32 = Schema.String.check(Schema.isPattern(/^[\w-]{43}$/));
const Label = (max: number) =>
	Schema.NonEmptyString.check(Schema.isMaxLength(max));

/** The machine a worker trusts to add browsers, and the most it may grant them. */
export const EnrollFrom = Schema.Struct({
	origin: ServeOrigin,
	key: Bytes32,
	rights: EnvironmentRights,
});
export type EnrollFrom = typeof EnrollFrom.Type;

const none = devicePermissions({ interactive: false, administrative: false });

/** What `conduit serve --enroll-from` takes. */
export function formatEnrollFrom({ origin, key, rights }: EnrollFrom) {
	const granted = Object.entries(devicePermissions(rights))
		.filter(([, allowed]) => allowed)
		.map(([name]) => name);
	return `${origin}#key=${key}${granted.length ? `&rights=${granted.join(",")}` : ""}`;
}

export function parseEnrollFrom(text: string): EnrollFrom | undefined {
	const [origin = "", hash = ""] = text.split("#", 2);
	const params = new URLSearchParams(hash);
	const names = params.get("rights")?.split(",") ?? [];
	if (
		[...params.keys()].some((name) => name !== "key" && name !== "rights") ||
		names.some((name) => !Object.hasOwn(none, name))
	)
		return;
	const value = {
		origin,
		key: params.get("key"),
		rights: { ...none, ...Object.fromEntries(names.map((n) => [n, true])) },
	};
	return Schema.is(EnrollFrom)(value) ? value : undefined;
}

export function matchesOrigin(pattern: string, origin: string) {
	const [head = "", tail] = pattern.split("*");
	if (tail === undefined) return origin === pattern;
	return (
		origin.length > head.length + tail.length &&
		origin.startsWith(head) &&
		origin.endsWith(tail) &&
		!/[.:/]/.test(origin.slice(head.length, -tail.length))
	);
}

export const PoolWorker = Schema.Struct({
	workerId: Label(128),
	environmentId: EnvironmentId,
	name: Label(80),
	origin: ServeOrigin,
});
export type PoolWorker = typeof PoolWorker.Type;

/**
 * An exact Serve origin, or one with a single `*` inside the machine name. The tailnet must be
 * spelled out, so no pattern reaches into somebody else's.
 */
const OriginPattern = Schema.String.check(
	Schema.isPattern(
		/^https:\/\/[a-z\d-]*\*?[a-z\d-]*\.[a-z\d-]+\.ts\.net(:\d{1,5})?$/,
	),
	// Browsers disagree on whether a URL's host may hold a `*`.
	Schema.makeFilter((value) => serveOrigin(value.replace("*", "x"))),
);
const Origins = Schema.Array(OriginPattern).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(32),
);

const distinct = (workers: readonly PoolWorker[]) =>
	(["workerId", "environmentId", "origin"] as const).every(
		(key) =>
			new Set(workers.map((worker) => worker[key])).size === workers.length,
	);

/** The inventory file. It names machines and grants nothing. */
export const WorkerInventory = Schema.Struct({
	origins: Origins,
	workers: Schema.Array(PoolWorker).check(
		Schema.isMaxLength(256),
		Schema.makeFilter(distinct),
	),
});
export type WorkerInventory = typeof WorkerInventory.Type;

const Source = Schema.String.check(
	Schema.isStartingWith("/"),
	Schema.isMaxLength(4096),
);

export const WorkerPoolAction = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("list") }),
	Schema.Struct({ kind: Schema.Literal("preview"), source: Source }),
	Schema.Struct({
		kind: Schema.Literal("approve"),
		source: Source,
		/** What the owner reviewed. Approval fails if the file has since changed. */
		origins: Origins,
		rights: EnvironmentRights,
	}),
	Schema.Struct({ kind: Schema.Literal("approveWorker"), worker: PoolWorker }),
	Schema.Struct({ kind: Schema.Literal("remove") }),
	Schema.Struct({
		kind: Schema.Literal("enroll"),
		environmentId: EnvironmentId,
		/** Digest of the worker's challenge. The challenge itself goes only to the worker. */
		challenge: Bytes32,
	}),
]);
export type WorkerPoolAction = typeof WorkerPoolAction.Type;

/** "outside": not at an allowed origin. "changed": an identity the owner approved elsewhere. */
export const PoolWorkerState = Schema.Literals([
	"approved",
	"outside",
	"changed",
]);
export type PoolWorkerState = typeof PoolWorkerState.Type;

export const WorkerPool = Schema.Struct({
	/** The key workers trust, at the origin they trust it from. */
	authority: Schema.Struct({ origin: ServeOrigin, key: Bytes32 }),
	pool: Schema.NullOr(
		Schema.Struct({
			id: Schema.String,
			source: Schema.String,
			origins: Schema.Array(Schema.String),
			rights: EnvironmentRights,
			/** Why the source can't be read now. `workers` is then empty. */
			error: Schema.optional(Schema.String),
			workers: Schema.Array(
				Schema.Struct({ ...PoolWorker.fields, state: PoolWorkerState }),
			),
		}),
	),
	preview: Schema.optional(
		Schema.Struct({ source: Schema.String, ...WorkerInventory.fields }),
	),
	grant: Schema.optional(Schema.String),
});
export type WorkerPool = typeof WorkerPool.Type;

/** What the approving machine signs. It works once, at one worker, for one browser and app. */
export const EnrollmentGrant = Schema.Struct({
	purpose: Schema.Literal("conduit.enroll.v1"),
	environmentId: EnvironmentId,
	worker: ServeOrigin,
	app: ServeOrigin,
	browser: Bytes32,
	challenge: Bytes32,
	rights: EnvironmentRights,
});
export type EnrollmentGrant = typeof EnrollmentGrant.Type;

export const EnrollmentChallenge = Schema.Struct({ challenge: Schema.String });
export const EnrollmentExchange = Schema.Struct({
	environmentId: Schema.String,
	challenge: Schema.String,
	grant: Schema.String,
});
