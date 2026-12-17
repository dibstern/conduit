// One subscription's authoritative map, and the pure function that moves it.
// Everything a subscription can say about the read model lands here, and the
// stores read the result. That is why envelope vocabulary — snapshot, upsert,
// remove, synchronized, sequence — stops at this module: past it there is a map
// of rows and a flag saying whether the server has told us we hold everything.
//
// Deliberately free of Svelte and of Effect. `reduce` is values in, values out,
// so ni8.5 T-14's harness can drive both delivery paths through it and compare
// final states, and so these semantics are testable without a socket or a store.
//
// **Where dedup lives.** Here, and nowhere else in the client's state path.
// The transport's resume (`resume.ts`) already promises the consumer one
// uninterrupted stream: it suppresses the members of the open group that a
// replay re-delivers. What it deliberately does NOT suppress is a change at a
// sequence BELOW the cursor — a coalesced replay re-derives current state, so a
// row we never saw can legitimately arrive there, and dropping it at the
// transport would lose it. Deciding whether a change is already covered needs
// the map, so it happens against the map.
//
// **Before synchronized, coverage above the floor is per row.** A replay
// comes back ascending from the resume point, so after reconnect row C at 11
// can follow row B at 12 held from the old connection. A global mark would drop C. What is
// true instead is narrower and sufficient: a row never goes backwards, so a
// change at or below the sequence we last applied FOR THAT ROW is already in
// it. `remove` records its sequence the same way, which is what stops a
// replayed upsert resurrecting a row the server has since deleted.
//
// **Snapshots and completed replays establish global coverage.** A snapshot
// is read in one transaction, so every change at or below its sequence is in its
// rows. It replaces the state whole: its rows, no per-row records, its sequence
// as the floor. A snapshot opens its stream, so nothing newer is held when it
// lands; if the server went back, it wins anyway. Commit-ordered delivery (ni8.5.13) makes synchronized another safe boundary:
// replay has filled any gaps through the highest version already held. Only
// then can that version become the floor and replace the retained tombstones.

/**
 * What a subscription has told us so far.
 *
 * Replaced whole on every change, never mutated: the dispatch layer reassigns
 * it, which is what makes a reactive read of `rows` fire.
 */
export interface SubscriptionState<T> {
	/** The rows, by id. This is the authoritative copy; stores are views of it. */
	readonly rows: ReadonlyMap<string, T>;
	/** The sequence each id was last changed at, removed ids included. */
	readonly versions: ReadonlyMap<string, number>;
	/** Coverage from a snapshot or completed replay; at or below it is covered. */
	readonly floor: number | undefined;
	/** True once the server has said we hold everything. Only a reset clears it:
	 *  a dropped socket resumes into the same stream, and resume ends in the
	 *  server's own "you are caught up" again. */
	readonly settled: boolean;
}

/**
 * One versioned shell envelope. Membership changes arrive only through the
 * feed, so every change carries its store sequence.
 */
export type Change<T> =
	| {
			readonly _tag: "snapshot";
			readonly rows: readonly T[];
			readonly sequence: number;
	  }
	| { readonly _tag: "synchronized" }
	| { readonly _tag: "upsert"; readonly item: T; readonly sequence: number }
	| {
			readonly _tag: "remove";
			readonly id: string;
			readonly sequence: number;
			/** The item is gone, not only out of this collection. */
			readonly deleted?: boolean | undefined;
			readonly projectSlug?: string | undefined;
			/** The draft a failed launch handed back as it deleted the session. */
			readonly returnedTo?: string | undefined;
	  };

/** A subscription that has been told nothing yet. */
export const emptySubscription = <T>(): SubscriptionState<T> => ({
	rows: new Map(),
	versions: new Map(),
	floor: undefined,
	settled: false,
});

/** Whether the map already reflects this change. */
const covered = <T>(
	state: SubscriptionState<T>,
	id: string,
	sequence: number,
): boolean => {
	if (state.floor !== undefined && sequence <= state.floor) return true;
	const applied = state.versions.get(id);
	return applied !== undefined && sequence <= applied;
};

const versionsWith = <T>(
	state: SubscriptionState<T>,
	id: string,
	sequence: number,
): ReadonlyMap<string, number> => new Map(state.versions).set(id, sequence);

/**
 * Fold one change into a subscription's map.
 *
 * `identify` names a row, because the wire does not agree on where the name
 * lives: a session row carries `id`, a transcript item carries it on the
 * message or event it wraps.
 */
export const reduce = <T>(
	state: SubscriptionState<T>,
	change: Change<T>,
	identify: (item: T) => string,
): SubscriptionState<T> => {
	switch (change._tag) {
		case "synchronized": {
			let floor = state.floor;
			const versions = new Map<string, number>();
			for (const [id, version] of state.versions) {
				floor = floor === undefined ? version : Math.max(floor, version);
				if (state.rows.has(id)) versions.set(id, version);
			}
			if (
				state.settled &&
				floor === state.floor &&
				versions.size === state.versions.size
			)
				return state;
			return { ...state, versions, floor, settled: true };
		}

		// A snapshot is the whole set at its sequence, and replaces what we hold.
		// It opens a subscription, so no live change can be newer than it, unless
		// the server went back (a restored store); the server wins then too
		// (conduit-test-y7eo.9).
		case "snapshot":
			return {
				rows: new Map(change.rows.map((item) => [identify(item), item])),
				versions: new Map(),
				floor: change.sequence,
				settled: state.settled,
			};

		case "upsert": {
			const id = identify(change.item);
			if (covered(state, id, change.sequence)) return state;
			return {
				...state,
				rows: new Map(state.rows).set(id, change.item),
				versions: versionsWith(state, id, change.sequence),
			};
		}

		case "remove": {
			if (covered(state, change.id, change.sequence)) return state;
			const rows = new Map(state.rows);
			rows.delete(change.id);
			return {
				...state,
				rows,
				versions: versionsWith(state, change.id, change.sequence),
			};
		}
	}
};
