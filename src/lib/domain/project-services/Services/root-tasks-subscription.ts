// Root Tasks Subscription (hyx7k.5)
// A browser's Task Runs: the runtime root of the session it opened, whole on opening, then what
// changed. Every read is of the whole root, so browsers of one root share it, and nothing in the
// store says when a run changed. What a browser was sent is its own stream's memory and nothing
// else's: a message carries the ended runs that differ from it, and a read that shows nothing new
// sends nothing.

import { Effect, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { advanceTouchesScope } from "../../../contracts/read-model-advance.js";
import type { RootMessage } from "../../../contracts/root-tasks.js";
import {
	loadRoots,
	runtimeRootOf,
} from "../../../persistence/effect/root-tasks-store.js";
import {
	changedSince,
	deriveRootMessage,
} from "../../../session/session-activity-view.js";
import { type Envelope, stream } from "./read-model-subscription.js";
import { ConfigTag } from "./services.js";
import { SessionEventBusTag } from "./session-event-bus.js";

/** What each read adds to what this stream has sent. */
const unsent = Stream.mapAccum(
	(): RootMessage | undefined => undefined,
	(
		sent,
		envelope: Envelope<RootMessage>,
	): readonly [RootMessage | undefined, readonly Envelope<RootMessage>[]] => {
		if (envelope._tag === "snapshot") return [envelope.rows[0], [envelope]];
		if (envelope._tag === "remove") return [undefined, [envelope]];
		if (envelope._tag !== "upsert") return [sent, [envelope]];
		const item = changedSince(sent, envelope.item);
		return [envelope.item, item ? [{ ...envelope, item }] : []];
	},
);

export const subscribeRootTasks = (
	sessionId: string,
): Stream.Stream<
	Envelope<RootMessage>,
	SqlError,
	SessionEventBusTag | ConfigTag | SqlClient.SqlClient
> =>
	Stream.unwrap(
		Effect.gen(function* () {
			const bus = yield* SessionEventBusTag;
			const { slug } = yield* ConfigTag;
			const context = yield* Effect.context<SqlClient.SqlClient>();
			// Subscribed before the first look, so no move is missed.
			const advances = yield* bus.subscribeAdvances();
			const rootNow = runtimeRootOf(sessionId).pipe(Effect.provide(context));
			const roots = Stream.concat(
				Stream.fromEffect(rootNow),
				Stream.chunks(advances).pipe(Stream.mapEffect(() => rootNow)),
			);
			return Stream.changes(roots).pipe(
				Stream.switchMap((rootId) =>
					stream<RootMessage, SqlError>({
						bus,
						source: {
							name: `root-tasks/${rootId}`,
							// A launching tool row, and so a run's detail, moves with its message.
							collections: ["sessions", "messages"],
							shareReads: true,
							read: () =>
								loadRoots([rootId]).pipe(
									Effect.map(({ version, roots }) => ({
										version,
										rows: roots.map((root) => ({
											item: deriveRootMessage(root),
											version,
										})),
									})),
									Effect.provide(context),
								),
							route: (advance) => ({
								moved: advanceTouchesScope(advance, { projectIds: [slug] }),
								removed: advance.removedSessionIds.filter(
									(id) => id === rootId,
								),
							}),
							resume: "rebase",
						},
					}).pipe(unsent),
				),
			);
		}),
	);
