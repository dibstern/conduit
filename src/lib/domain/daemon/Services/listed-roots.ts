// The session list's root messages (hyx7k.6)
// Every row of the session list is a runtime root, and a connection that lists it is sent its open
// runs and statuses beside its row, on the same stream. What it was sent is this connection's memory
// and nothing else's, so a new connection, or a new snapshot of the list, starts it empty. Ended
// runs are the opened root's stream's to send (root-tasks-subscription.ts).

import { channel } from "node:diagnostics_channel";
import { Duration, Effect, Stream } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { ReadModelAdvance } from "../../../contracts/read-model-advance.js";
import type { RootMessage } from "../../../contracts/root-tasks.js";
import type { ShellEnvelope } from "../../../contracts/ws-rpc.js";
import {
	loadRoots,
	runtimeRootsOf,
} from "../../../persistence/effect/root-tasks-store.js";
import {
	changedSince,
	deriveRootMessage,
} from "../../../session/session-activity-view.js";
import type { SessionInfo } from "../../../shared-types.js";
import type { Envelope } from "../../project-services/Services/read-model-subscription.js";
import { SessionEventBusTag } from "../../project-services/Services/session-event-bus.js";

/** What one read of listed roots asked the store for and cost, for tests and load measurements. */
export interface ListedRootsRead {
	readonly rootIds: readonly string[];
	readonly ms: number;
}

const listedRootsReads = channel("conduit:listed-roots-read");

type Row = Envelope<Pick<SessionInfo, "id">>;
type Advance = ReadModelAdvance & { readonly dropped?: boolean };

/** What one connection lists, from its first row on, and was last sent of each root. */
interface Memory {
	listed?: Set<string>;
	readonly sent: Map<string, RootMessage>;
}

/** What one batch may have changed: every listed root, or these and those a named session is in. */
interface Due {
	everything: boolean;
	readonly roots: Set<string>;
	readonly named: Set<string>;
}

const noteAdvance = (due: Due, advance: Advance) => {
	if (advance.dropped) due.everything = true;
	for (const id of advance.sessionIds) due.named.add(id);
	for (const id of advance.removedSessionIds) due.named.add(id);
};

const noteRow = <E, R>(
	memory: Memory,
	due: Due,
	row: Row,
	listing: Effect.Effect<readonly string[], E, R>,
) =>
	Effect.gen(function* () {
		if (row._tag === "snapshot") {
			memory.listed = new Set(row.rows.map(({ id }) => id));
			memory.sent.clear();
			due.everything = true;
			return;
		}
		if (memory.listed === undefined) {
			memory.listed = new Set(yield* listing);
			due.everything = true;
		}
		if (row._tag === "upsert" && !memory.listed.has(row.item.id)) {
			memory.listed.add(row.item.id);
			due.roots.add(row.item.id);
		}
		if (row._tag === "remove") {
			memory.listed.delete(row.id);
			memory.sent.delete(row.id);
		}
	});

/** The roots the named sessions run in now, and those last sent with a status for one of them. */
const rootsNamed = ({ sent }: Memory, named: ReadonlySet<string>) =>
	Effect.map(runtimeRootsOf([...named]), (roots) => [
		...roots,
		...[...sent]
			.filter(([, { statuses }]) =>
				Object.keys(statuses).some((id) => named.has(id)),
			)
			.map(([id]) => id),
	]);

/** What `memory`'s connection has not been told of `rootIds`. */
const unsent = ({ sent }: Memory, rootIds: readonly string[]) =>
	Effect.gen(function* () {
		const [elapsed, { roots }] = yield* Effect.timed(
			loadRoots(rootIds, "open"),
		);
		if (listedRootsReads.hasSubscribers)
			listedRootsReads.publish({
				rootIds,
				ms: Duration.toMillis(elapsed),
			} satisfies ListedRootsRead);
		return roots.flatMap((root) => {
			const now = { ...deriveRootMessage(root), ended: [] };
			const message = changedSince(sent.get(root.rootId), now);
			sent.set(root.rootId, now);
			return message ? [message] : [];
		});
	});

/** The message, if any, for what one batch changed. */
const rootsFrame = (memory: Memory, due: Due) =>
	Effect.gen(function* () {
		const listed = memory.listed ?? new Set();
		if (!due.everything && due.named.size > 0)
			for (const id of yield* rootsNamed(memory, due.named)) due.roots.add(id);
		const rootIds = [...(due.everything ? listed : due.roots)].filter((id) =>
			listed.has(id),
		);
		const roots = rootIds.length === 0 ? [] : yield* unsent(memory, rootIds);
		return roots.length === 0 ? [] : [{ _tag: "roots", roots } as const];
	});

/** `rows`, with a message of the listed roots' open runs and statuses after what may change them. */
export const withListedRoots = <R extends Row, E, C, E2, C2>(
	rows: Stream.Stream<R, E, C>,
	/** The ids listed now, for a stream that resumes and so names only the rows that moved. */
	listing: Effect.Effect<readonly string[], E2, C2>,
) =>
	Stream.unwrap(
		Effect.gen(function* () {
			const bus = yield* SessionEventBusTag;
			// Subscribed before the rows are read, so no change after a root's read is missed.
			const advances = yield* bus.subscribeAdvances();
			const memory: Memory = { sent: new Map() };
			/** The rows of one batch as they came, then one message for all it changed. */
			const follow = (batch: readonly (R | Advance)[]) => {
				const due: Due = {
					everything: false,
					roots: new Set(),
					named: new Set(),
				};
				const envelopes = Effect.gen(function* () {
					const passed: R[] = [];
					for (const item of batch) {
						if ("_tag" in item) {
							passed.push(item);
							yield* noteRow(memory, due, item, listing);
						} else noteAdvance(due, item);
					}
					return passed;
				});
				return Stream.concat(
					Stream.fromIterableEffect(envelopes),
					Stream.fromIterableEffect(
						Effect.suspend(() => rootsFrame(memory, due)),
					),
				);
			};
			return Stream.merge(rows, advances, { haltStrategy: "left" }).pipe(
				Stream.chunks,
				Stream.flatMap(follow),
			);
		}),
	) satisfies Stream.Stream<ShellEnvelope | R, E | E2 | SqlError, unknown>;
