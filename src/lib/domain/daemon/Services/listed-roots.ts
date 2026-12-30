// The session list's root messages (hyx7k.6)
// Every row of the session list is a runtime root, and a connection is sent the open runs and
// statuses of each, on the same stream, and of each root of its projects that has no row, an
// archived one say, while something in it is open. This is the one place that decides which roots a
// browser holds: it says when it follows one no longer, and its first message replaces all the
// browser held. What it was sent is this connection's memory and nothing else's, so a new
// connection, or a new snapshot of the list, starts it empty. Ended runs are the opened root's
// stream's to send (root-tasks-subscription.ts).

import { channel } from "node:diagnostics_channel";
import { Duration, Effect, Stream } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { ReadModelAdvance } from "../../../contracts/read-model-advance.js";
import type { RootMessage } from "../../../contracts/root-tasks.js";
import type { ShellEnvelope } from "../../../contracts/ws-rpc.js";
import {
	loadOpenRootIds,
	loadRoots,
	runtimeRootsOf,
	sessionsInProjects,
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

/** What one connection lists, from its first row on, and was last sent of each root it follows. */
interface Memory {
	readonly projectIds: readonly string[];
	listed?: Set<string>;
	readonly sent: Map<string, RootMessage>;
}

/** What one batch may have changed: every root, or these and those a named session is in. */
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

const noteRow = (memory: Memory, due: Due, row: Row) =>
	Effect.gen(function* () {
		if (row._tag === "snapshot") {
			memory.listed = new Set(row.rows.map(({ id }) => id));
			due.everything = true;
			return;
		}
		// A stream that resumes names only the rows that moved.
		if (memory.listed === undefined) {
			memory.listed = new Set(
				yield* sessionsInProjects(memory.projectIds, "listed"),
			);
			due.everything = true;
		}
		if (row._tag === "upsert" && !memory.listed.has(row.item.id)) {
			memory.listed.add(row.item.id);
			due.roots.add(row.item.id);
		}
		if (row._tag === "remove") {
			memory.listed.delete(row.id);
			due.roots.add(row.id);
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

const readRoots = (rootIds: readonly string[]) =>
	Effect.gen(function* () {
		const [elapsed, { roots }] = yield* Effect.timed(
			loadRoots(rootIds, "open"),
		);
		if (listedRootsReads.hasSubscribers)
			listedRootsReads.publish({
				rootIds,
				ms: Duration.toMillis(elapsed),
			} satisfies ListedRootsRead);
		return roots.map(
			(root): RootMessage => ({ ...deriveRootMessage(root), ended: [] }),
		);
	});

const isBusy = ({ open, statuses }: RootMessage) =>
	open.length > 0 || Object.values(statuses).some((word) => word !== "idle");

/** What `memory`'s connection has not been told of `rootIds`, and which it follows no longer. */
const unsent = (
	{ projectIds, sent }: Memory,
	listed: ReadonlySet<string>,
	rootIds: readonly string[],
) =>
	Effect.gen(function* () {
		const unlisted = new Set(
			yield* sessionsInProjects(
				projectIds,
				rootIds.filter((id) => !listed.has(id)),
			),
		);
		const read = rootIds.filter((id) => listed.has(id) || unlisted.has(id));
		const roots = read.length === 0 ? [] : yield* readRoots(read);
		const followed = new Map(
			roots
				.filter((now) => listed.has(now.rootId) || isBusy(now))
				.map((now) => [now.rootId, now]),
		);
		return rootIds.flatMap((rootId): RootMessage[] => {
			const now = followed.get(rootId);
			if (now === undefined)
				return sent.delete(rootId)
					? [{ rootId, open: [], ended: [], statuses: {} }]
					: [];
			const message = changedSince(sent.get(rootId), now);
			sent.set(rootId, now);
			return message ? [message] : [];
		});
	});

/** The message, if any, for what one batch changed: all there is to hold, or what moved. */
const rootsFrame = (memory: Memory, due: Due) =>
	Effect.gen(function* () {
		const { listed, sent } = memory;
		if (listed === undefined) return [];
		if (due.everything) {
			sent.clear();
			const open = yield* loadOpenRootIds;
			const roots = yield* unsent(memory, listed, [
				...new Set([...listed, ...open]),
			]);
			return [{ _tag: "roots", whole: true, roots } as const];
		}
		if (due.named.size > 0)
			for (const id of yield* rootsNamed(memory, due.named)) due.roots.add(id);
		if (due.roots.size === 0) return [];
		const roots = yield* unsent(memory, listed, [...due.roots]);
		return roots.length === 0 ? [] : [{ _tag: "roots", roots } as const];
	});

/** The `rows` of these projects, with a roots message after what may change one. */
export const withListedRoots = <R extends Row, E, C>(
	rows: Stream.Stream<R, E, C>,
	projectIds: readonly string[],
) =>
	Stream.unwrap(
		Effect.gen(function* () {
			const bus = yield* SessionEventBusTag;
			// Subscribed before the rows are read, so no change after a root's read is missed.
			const advances = yield* bus.subscribeAdvances();
			const memory: Memory = { projectIds, sent: new Map() };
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
							yield* noteRow(memory, due, item);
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
	) satisfies Stream.Stream<ShellEnvelope | R, E | SqlError, unknown>;
