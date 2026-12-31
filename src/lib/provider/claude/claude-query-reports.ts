import { Effect } from "effect";
import type { Query } from "./types.js";

/**
 * Tells the host of each SDK query, once when it starts and once when it ends (CONTRACT 6.1, 8.3).
 * Its stream's consumer tells the end, after all the query said. Until one reads it, whoever closes
 * the query, or finds it gone, tells it.
 */
export const makeClaudeQueryReports = (host: {
	readonly onQueryStarted?: (query: Query) => void;
	readonly onQueryEnded?: (query: Query, asked: boolean) => void;
}) => {
	const unread = new Set<Query>();
	const endUnread = (query: Query, asked: boolean) =>
		Effect.sync(() => {
			if (unread.delete(query)) host.onQueryEnded?.(query, asked);
		});
	return {
		started: (query: Query) => {
			unread.add(query);
			host.onQueryStarted?.(query);
		},
		/** Consumes the query's stream; `asked` is read at its end. */
		read: <E>(
			query: Query,
			consume: Effect.Effect<void, E>,
			asked: () => boolean,
		) =>
			Effect.suspend(() =>
				unread.delete(query)
					? Effect.ensuring(
							consume,
							Effect.sync(() => host.onQueryEnded?.(query, asked())),
						)
					: consume,
			),
		/** The query failed by itself. */
		died: (query: Query) => endUnread(query, false),
		/** Conduit closed the query. */
		closed: (query: Query) => endUnread(query, true),
		close: (query: Query) =>
			Effect.try(() => query.close()).pipe(
				Effect.ignore,
				Effect.andThen(endUnread(query, true)),
			),
	};
};

export type ClaudeQueryReports = ReturnType<typeof makeClaudeQueryReports>;
