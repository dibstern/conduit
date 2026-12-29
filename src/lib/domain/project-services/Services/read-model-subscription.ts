// Read-Model Subscription (Effect)
// Generic base+live orchestration for read-model subscriptions.
//
// stream – turns a SubscriptionSource plus the read-model advance signal into
//          one ordered Stream<Envelope<T>>. It owns every invariant that is not
//          about rows: subscribe-before-read, cold start vs resume, the single
//          `synchronized` boundary per base, dedup, and Scope-based teardown. It never
//          inspects the payload `T`.
//
// The version column (ni8.5 §7) is why this is small. Change notification,
// resume point and high-water mark are one number, so the orchestrator holds
// one query window, and the source is asked the
// same question — "what moved in this version window?" — for the cold-start
// base, for a resume catch-up, and for every live advance. There is no second
// notification path to keep in step with it, which is the whole point: a source
// carrying its own would be a second producer.
//
// The commit seam publishes advances in commit order. Bounded reads cannot
// retire queued removals; each upsert retains its row version for resume dedup.
// A dropped bus publication catches up through durable tombstones, or forces a
// fresh snapshot when the source cannot cover the missing removal signals.
//
// Because every subscriber asks the same question, devices watching the same
// thing ask it with the same window: subscribers of one shareable source share
// its latest window read, and a subscriber that finds several advances queued
// asks once, through the newest routed one. Neither waits for anything but the
// read itself.

import { channel } from "node:diagnostics_channel";
import {
	Array as Arr,
	Deferred,
	Effect,
	Ref,
	type Schema,
	Stream,
} from "effect";
import type {
	ReadModelAdvance,
	ReadModelCollection,
} from "../../../contracts/read-model-advance.js";
import {
	digestRows,
	type EnvelopeSchema,
	type ResumeBase,
	ResumeChecksum,
} from "../../../contracts/ws-rpc.js";
import type { SessionEventBus } from "./session-event-bus.js";

/**
 * What a subscriber receives: a base (cold start, and any resume a source
 * cannot serve incrementally), a `synchronized` boundary once that base is
 * complete, then upserts and removes. Every `sequence` is a read-model version.
 */
export type Envelope<T> = Schema.Schema.Type<
	ReturnType<typeof EnvelopeSchema<T, T, never>>
>;

/** A row and the read-model version it last moved at. */
export interface VersionedRow<T> {
	readonly item: T;
	readonly version: number;
}

/**
 * Half-open window of read-model versions: `after < version <= through`.
 * Omitting `after` means from before the first version; omitting `through`
 * means up to whatever the read-model currently holds.
 */
export interface VersionRange {
	readonly after?: number;
	readonly through?: number;
}

/** What an advance means to one subscription. */
export interface AdvanceRoute {
	/** Whether a row this subscription serves may have moved — so, re-query. */
	readonly moved: boolean;
	/**
	 * Rows that are gone, named in the SUBSCRIPTION's own id space because a
	 * `remove` id is what the client keys its collection by. A deleted row
	 * leaves no version behind to find (§8), so this is the one thing a query
	 * cannot answer and the advance has to carry.
	 */
	readonly removed: readonly string[];
}

/**
 * The one adapter a concrete source implements (detail, shell, …).
 *
 * Two questions and a policy. The orchestrator builds every envelope from the
 * answers; the source owns only its SQL and its id space.
 */
export interface SubscriptionSource<T, E = never> {
	/**
	 * Stable name of what `read` asks the store, parameters included
	 * (`session-detail/<id>`). Diagnostics label each read with it.
	 */
	readonly name: string;
	/** Collections whose changes can affect this source's rows. */
	readonly collections: readonly ReadModelCollection[];
	/**
	 * Whether `read` is a pure function of the range and the store, keeping no
	 * per-subscriber state. Subscribers with the same `shareKey` or source name
	 * then share its latest live window read.
	 */
	readonly shareReads?: boolean;
	/** Read-sharing identity when the diagnostic name covers multiple scopes. */
	readonly shareKey?: string;
	/**
	 * Whether a ranged `read` answers through its `version` even when the range
	 * ended sooner, as one whose row is a whole view must. The next window then
	 * opens after that version, so what was read ahead is not sent twice.
	 */
	readonly readsAhead?: boolean;
	/**
	 * The rows this subscription serves that moved inside `range`, each with the
	 * version it moved at, and the read-model version the answer is current
	 * through. Omit `range` for a base read; a source may bound that base and
	 * return page information for snapshots. Rows and version must be read
	 * coherently: the version is what the subscriber will resume from.
	 *
	 * A resume read is also given the client's `base`, if it sent one. It may
	 * answer `"snapshot"` when a bounded preflight declines the catch-up.
	 */
	readonly read: (
		range?: VersionRange,
		base?: ResumeBase,
	) => Effect.Effect<
		| {
				readonly rows: readonly VersionedRow<T>[];
				readonly version: number;
				readonly hasMore?: boolean;
				readonly cursor?: string;
				/**
				 * Tombstones in a ranged read; a base snapshot represents absence
				 * directly. `deleted` marks an item that is gone, not only out of
				 * this collection.
				 */
				readonly removed?: readonly {
					readonly id: string;
					readonly version: number;
					readonly deleted?: boolean;
					readonly projectSlug?: string;
				}[];
				/**
				 * The oldest cursor the tombstones cover. A resume from below it, or
				 * from above `version` (a reset or restored store), is rebased.
				 */
				readonly removedSince?: number;
				/**
				 * Read with a `base` only: the id and version of every row in the
				 * set that base began, as it stands at `version`, in the same
				 * transaction and without reading a row's body. Absent when the
				 * source cannot place that base, such as a page cursor that is
				 * gone; the resume then gets a snapshot. A source may skip it when
				 * the cursor already means one (see `removedSince`).
				 */
				readonly listing?: Iterable<readonly [id: string, version: number]>;
		  }
		| "snapshot",
		E
	>;
	/** Scope one advance or name removals. Called for every advance; no reads. */
	readonly route?: (advance: ReadModelAdvance) => AdvanceRoute;
	/**
	 * How a resume is served.
	 *
	 * `catchUp` — ranged reads return every surviving changed row and every
	 * removal past the cursor, each at its own version. Sources with deletions
	 * need durable tombstones to provide that history.
	 *
	 * `rebase` — re-read the whole set and send it as a fresh base. Absence is
	 * the removal.
	 */
	readonly resume: "catchUp" | "rebase";
	/** Bounded views can reconcile membership by replacing their whole interval. */
	readonly live?: "snapshot";
}

/**
 * One source read, published on `conduit:read-model-read` so a test harness can
 * count reads per change (conduit-test-y7eo.1). A shared window is published
 * once, by the subscriber that reads it. Nothing is built or published unless
 * something subscribes.
 */
export interface ReadModelRead {
	/** The source's {@link SubscriptionSource.name}. */
	readonly source: string;
	readonly kind: "base" | "resume" | "replacement" | "window" | "overflow";
	readonly range?: VersionRange;
}

const readModelReads = channel("conduit:read-model-read");

/**
 * The latest live window read per shareable source identity, per bus (its version
 * space), kept while any subscriber of that source is. An answer stays valid
 * once read: a row that moves again moves past `through`, into the next window
 * every reader of this one will ask. So it serves everyone asking the same
 * window, or a narrower one ending there, whether they ask during the read or
 * after it, and however their streams are paced.
 */
const latestWindows = new WeakMap<
	SessionEventBus,
	Map<string, { holders: number; latest?: LatestWindow }>
>();

interface LatestWindow {
	readonly after: number;
	readonly through: number;
	readonly read: Effect.Effect<unknown, unknown>;
}

/** Whether a read's tombstones no longer reach back to a cursor. */
const forgotSince = (
	cursor: number,
	{ removedSince = cursor }: { readonly removedSince?: number },
) => cursor < removedSince;

/** The version a window's read answered through: its end, or its own when it read ahead. */
const answeredThrough = (
	{ readsAhead }: { readonly readsAhead?: boolean },
	through: number,
	version: number,
) => (readsAhead ? version : through);

const deltaEnvelopes = <T>(
	rows: readonly VersionedRow<T>[],
	removed: readonly {
		readonly id: string;
		readonly version: number;
		readonly deleted?: boolean;
		readonly projectSlug?: string;
		readonly returnedTo?: string;
	}[],
): Envelope<T>[] =>
	[
		...removed.map(({ id, version, deleted, projectSlug, returnedTo }) => ({
			_tag: "remove" as const,
			id,
			sequence: version,
			...(deleted === true ? { deleted } : {}),
			...(projectSlug === undefined ? {} : { projectSlug }),
			...(returnedTo === undefined ? {} : { returnedTo }),
		})),
		...rows.map(({ item, version }) => ({
			_tag: "upsert" as const,
			item,
			sequence: version,
		})),
	].sort(
		(left, right) =>
			left.sequence - right.sequence ||
			Number(right._tag === "remove") - Number(left._tag === "remove"),
	);

/**
 * Produce one ordered subscription stream from a {@link SubscriptionSource}.
 *
 * - Cold start (`resumeFromSequence` undefined): `snapshot` → `synchronized` →
 *   live upserts and removes.
 * - Resume, `catchUp` source: one delta per row or tombstone past the cursor, in
 *   version order and at its own version → `synchronized` → live. No base
 *   envelope; the client already holds one.
 * - Resume, `rebase` source: a fresh `snapshot` → `synchronized` → live.
 *
 * The server wins a resume it cannot trust: a cursor behind the tombstones or
 * ahead of the store, a catch-up larger than a snapshot, or a `resumeBase` the
 * source cannot place each get a snapshot. A catch-up against a `resumeBase`
 * ends in a `synchronized` carrying the {@link ResumeChecksum} of the base set,
 * so the client can find out that what it holds is not what the server does
 * (conduit-test-y7eo.9).
 *
 * The advance subscription is acquired BEFORE the base read, so an advance
 * published during that read is buffered rather than lost. It does not need a
 * filter afterwards: the base carries the version it was read at, and an
 * advance at or below it is by definition already accounted for in the base —
 * a row it moved is in the base, and a row it removed is absent from it.
 * A bus overflow catches up through a shared window when the source's durable
 * tombstones cover the cursor; otherwise it replaces the view with a snapshot
 * and synchronized boundary. Lifecycle is the ambient Scope of the stream.
 */
export const stream = <T, E = never>(options: {
	readonly source: SubscriptionSource<T, E>;
	readonly bus: SessionEventBus;
	readonly resumeFromSequence?: number;
	/** What the resuming client holds its changes on top of. */
	readonly resumeBase?: ResumeBase;
}): Stream.Stream<Envelope<T>, E> =>
	Stream.unwrap(
		Effect.gen(function* () {
			// Buffers from this instant.
			const advances = yield* options.bus.subscribeAdvances();
			const read = (
				kind: ReadModelRead["kind"],
				range?: VersionRange,
				base?: ResumeBase,
			) =>
				Effect.suspend(() => {
					if (readModelReads.hasSubscribers)
						readModelReads.publish({
							source: options.source.name,
							kind,
							...(range === undefined ? {} : { range }),
						} satisfies ReadModelRead);
					return options.source.read(range, base);
				});
			const readRequired = (
				kind: Exclude<ReadModelRead["kind"], "resume">,
				range?: VersionRange,
			) =>
				read(kind, range).pipe(
					Effect.flatMap((result) =>
						result === "snapshot"
							? Effect.die(
									new Error("Only a resume read can request a snapshot"),
								)
							: Effect.succeed(result),
					),
				);
			type SourceRead = Effect.Success<ReturnType<typeof readRequired>>;
			const name = options.source.shareKey ?? options.source.name;
			const shared =
				options.source.shareReads === true
					? yield* Effect.acquireRelease(
							Effect.sync(() => {
								const sources =
									latestWindows.get(options.bus) ??
									new Map<string, { holders: number; latest?: LatestWindow }>();
								latestWindows.set(options.bus, sources);
								const entry = sources.get(name) ?? { holders: 0 };
								sources.set(name, entry);
								entry.holders += 1;
								return entry;
							}),
							(entry) =>
								Effect.sync(() => {
									entry.holders -= 1;
									if (entry.holders === 0)
										latestWindows.get(options.bus)?.delete(name);
								}),
						)
					: undefined;
			const readWindow = (
				after: number,
				through: number,
				kind: "window" | "overflow" = "window",
			): Effect.Effect<SourceRead, E> => {
				if (shared === undefined) return readRequired(kind, { after, through });
				// Uninterruptible from the miss until the read settles, so an asker
				// interrupted after publishing its window cannot strand a joiner.
				// Only a joiner's wait stays interruptible. A joiner shares the
				// asker's answer, failure included.
				return Effect.uninterruptibleMask((restore) =>
					Effect.suspend(() => {
						const latest = shared.latest;
						if (latest?.through === through && latest.after <= after)
							// Keyed by this source's identity, so it holds this source's answer.
							return restore(latest.read as Effect.Effect<SourceRead, E>).pipe(
								Effect.map((window) => ({
									...window,
									rows: window.rows.filter((row) => row.version > after),
									removed: (window.removed ?? []).filter(
										(row) => row.version > after,
									),
								})),
							);
						const deferred = Deferred.makeUnsafe<SourceRead, E>();
						const window = { after, through, read: Deferred.await(deferred) };
						shared.latest = window;
						// A failure is not kept for later readers.
						return readRequired(kind, { after, through }).pipe(
							Effect.exit,
							Effect.tap((exit) => {
								if (exit._tag === "Failure" && shared.latest === window)
									delete shared.latest;
								return Deferred.done(deferred, exit);
							}),
							Effect.flatten,
						);
					}),
				);
			};

			const after = options.resumeFromSequence;
			const resumeBase = after === undefined ? undefined : options.resumeBase;
			const resumed =
				after !== undefined && options.source.resume === "catchUp"
					? yield* read("resume", { after }, resumeBase)
					: undefined;
			// Tombstones cannot cover a cursor older than they are, or one the
			// store never reached, and a catch-up past a snapshot's size is
			// worse than one: those get a fresh base instead. So does a base the
			// source cannot list, which could not be checked.
			const catchUp =
				resumed !== undefined &&
				resumed !== "snapshot" &&
				after !== undefined &&
				!forgotSince(after, resumed) &&
				after <= resumed.version &&
				(resumeBase === undefined || resumed.listing !== undefined);
			const checksum =
				catchUp && resumeBase !== undefined && resumed.listing !== undefined
					? ResumeChecksum.make(
							digestRows(resumed.listing, resumeBase.sequence),
						)
					: undefined;
			const base = catchUp ? resumed : yield* readRequired("base");
			// The counter the base was read at, not the newest row in it: what the
			// live arm must not re-read, and what a resuming client resumes from.
			const seen = yield* Ref.make(base.version);
			const baseFloor = yield* Ref.make(base.version);

			const opening: Envelope<T>[] = catchUp
				? deltaEnvelopes(base.rows, base.removed ?? [])
				: [
						{
							_tag: "snapshot" as const,
							rows: base.rows.map(({ item }) => item),
							sequence: base.version,
							...(base.hasMore === undefined ? {} : { hasMore: base.hasMore }),
							...(base.cursor === undefined ? {} : { cursor: base.cursor }),
						},
					];
			opening.push({
				_tag: "synchronized" as const,
				...(checksum === undefined ? {} : { checksum }),
			});

			const replace = Effect.gen(function* () {
				const replacement = yield* readRequired("replacement");
				yield* Ref.set(seen, replacement.version);
				yield* Ref.set(baseFloor, replacement.version);
				return [
					{
						_tag: "snapshot",
						rows: replacement.rows.map(({ item }) => item),
						sequence: replacement.version,
						...(replacement.hasMore === undefined
							? {}
							: { hasMore: replacement.hasMore }),
						...(replacement.cursor === undefined
							? {}
							: { cursor: replacement.cursor }),
					},
					{ _tag: "synchronized" },
				] satisfies Envelope<T>[];
			});

			// A chunk is every advance already queued, so a burst costs one read.
			const envelopeBatches = Stream.mapEffect(
				Stream.chunks(advances),
				(chunk): Effect.Effect<Envelope<T>[], E> =>
					Effect.gen(function* () {
						// A publication gap can hide any move or removal. Catch up
						// through durable tombstones, replacing only when unsupported
						// or when their coverage does not reach the cursor.
						// An unrelated surviving advance can carry the gap that lost
						// an in-scope change, so routing must not hide overflow.
						const overflow = chunk.some((advance) => advance.dropped === true);
						if (overflow && options.source.resume !== "catchUp")
							return yield* replace;
						const floor = yield* Ref.get(baseFloor);
						// The commit seam publishes in commit order. The chunk's window
						// closes at its newest routed advance, or newest advance after
						// overflow, where a gap may hide a routed move. It opens where
						// the last window closed: a commit that publishes nothing may
						// still have stamped a row in between.
						let through: number | undefined;
						const removed: { id: string; version: number }[] = [];
						for (const advance of chunk) {
							// Already accounted for in a coherent base, removals included.
							if (advance.version <= floor) continue;
							const route = options.source.route?.(advance) ?? {
								moved: true,
								removed: [],
							};
							const moved =
								route.moved &&
								advance.collections.some((collection) =>
									options.source.collections.includes(collection),
								);
							// Cascaded removals still reach each subscriber's held ids.
							if (overflow || moved || route.removed.length > 0) {
								through = advance.version;
								for (const id of route.removed)
									removed.push({ id, version: advance.version });
							}
						}
						if (through === undefined) return [];
						if (options.source.live === "snapshot") return yield* replace;

						// A removal also closes the window, so catch up every row before
						// moving the watermark past it. Removals sort first within a
						// version: the client should drop before it adds, so a delete
						// and a re-create that land together settle on the survivor.
						const cursor = yield* Ref.get(seen);
						// An earlier read ran ahead of this advance and answered it.
						if (options.source.readsAhead && through <= cursor)
							return deltaEnvelopes<T>([], removed);
						const window = yield* readWindow(
							cursor,
							through,
							overflow ? "overflow" : "window",
						);
						if (overflow && forgotSince(cursor, window)) return yield* replace;
						yield* Ref.set(
							seen,
							answeredThrough(options.source, through, window.version),
						);
						return deltaEnvelopes(window.rows, [
							...removed,
							...(window.removed ?? []),
						]);
					}),
			);
			const nonEmptyBatches = Stream.filter(
				envelopeBatches,
				Arr.isArrayNonEmpty,
			);
			const live = Stream.flattenArray(nonEmptyBatches);

			return Stream.concat(Stream.fromIterable(opening), live);
		}),
	);
