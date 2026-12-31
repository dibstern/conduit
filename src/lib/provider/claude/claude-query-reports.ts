import { Effect } from "effect";
import type { Query } from "./types.js";

/**
 * Tells the host once when a query starts and once when it ends (CONTRACT 6.1, 8.3). Its stream's
 * consumer tells the end, after all the query said. A query that nothing consumed opened no run, so
 * why it ended matters to nobody: its end says asked.
 */
export const makeClaudeQueryReports = (host: {
	readonly onQueryStarted?: (query: Query) => void;
	readonly onQueryEnded?: (query: Query, asked: boolean) => void;
}) => {
	const unread = new Set<Query>();
	return {
		started: (query: Query) => {
			unread.add(query);
			host.onQueryStarted?.(query);
		},
		/** Consumes the query's stream; `asked` is read when it ends. */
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
		/** Conduit is done with the query. If nothing consumed it, this is its end. */
		abandoned: (query: Query) => {
			if (unread.delete(query)) host.onQueryEnded?.(query, true);
		},
	};
};

export type ClaudeQueryReports = ReturnType<typeof makeClaudeQueryReports>;
