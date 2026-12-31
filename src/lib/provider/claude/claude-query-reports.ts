import { Effect } from "effect";
import type { ClaudeProviderInstanceDeps } from "./claude-provider-runtime.js";
import type { Query, SDKMessage, SDKUserMessage } from "./types.js";

type QueryFactory = NonNullable<ClaudeProviderInstanceDeps["queryFactory"]>;

/**
 * Makes each SDK query, and tells the host once when it starts and once when it ends (CONTRACT 6.1,
 * 8.3). Its stream's consumer tells the end, after all the query said; if nothing consumed it,
 * closing it does. Neither says why it ended: `watchQuery` saw that.
 */
export const makeClaudeQueryReports = (
	host: {
		readonly onQueryStarted?: (query: Query) => void;
		readonly onQueryEnded?: (query: Query, asked: boolean) => void;
	},
	queryFactory: QueryFactory,
) => {
	/** The queries nothing has consumed yet, and whether each one's end was asked. */
	const unread = new Map<Query, () => boolean>();
	return {
		/** `create` calls the factory once, and may wrap the query it gets. */
		start: (create: (queryFactory: QueryFactory) => Query): Query => {
			let asked = () => true;
			const query = create((params) => {
				const watched = watchQuery(queryFactory, params, () => {
					if (unread.delete(query)) host.onQueryEnded?.(query, asked());
				});
				asked = watched.asked;
				return watched.query;
			});
			unread.set(query, asked);
			host.onQueryStarted?.(query);
			return query;
		},
		read: <E>(query: Query, consume: Effect.Effect<void, E>) =>
			Effect.suspend(() => {
				const asked = unread.get(query);
				if (!asked) return consume;
				unread.delete(query);
				return Effect.ensuring(
					consume,
					Effect.sync(() => host.onQueryEnded?.(query, asked())),
				);
			}),
	};
};

export type ClaudeQueryReports = ReturnType<typeof makeClaudeQueryReports>;

/**
 * The SDK's own query, under any wrapper, and who ended it: whichever came first. Conduit ends it by
 * closing it, its input or its abort signal, or by an interrupt it has not answered. Otherwise it
 * ended by itself, once it fails to initialize, stops reading its input, or its messages end.
 */
function watchQuery(
	queryFactory: QueryFactory,
	params: Parameters<QueryFactory>[0],
	onClose: () => void,
) {
	let endAsked: boolean | undefined;
	let interrupting = false;
	const closing = () => {
		endAsked ??= true;
	};
	const gone = () => {
		endAsked ??=
			interrupting || params.options?.abortController?.signal.aborted === true;
	};
	const query = queryFactory({
		...params,
		prompt: watchInput(params.prompt, closing, gone),
	});
	/** Hears each message before the consumer does, and gives it the SDK's own promise. */
	const messages = (): AsyncIterator<SDKMessage> => {
		const iterator = query[Symbol.asyncIterator]();
		return {
			next: () => {
				const next = iterator.next();
				next.then(({ done, value }) => {
					if (done) gone();
					else if (value.type === "result") interrupting = false;
				}, gone);
				return next;
			},
		};
	};
	const watched: Pick<Query, "close" | "interrupt" | "initializationResult"> & {
		[Symbol.asyncIterator]: typeof messages;
	} = {
		close: () => {
			closing();
			try {
				query.close();
			} finally {
				onClose();
			}
		},
		interrupt: () => {
			const answer = query.interrupt();
			interrupting = true;
			answer.catch(() => {
				interrupting = false;
			});
			return answer;
		},
		initializationResult: () => {
			const result = query.initializationResult();
			result.catch(gone);
			return result;
		},
		[Symbol.asyncIterator]: messages,
	};
	return {
		/** A query its consumer left running is Conduit's to end. */
		asked: () => endAsked ?? true,
		query: new Proxy(query, {
			get(target, key) {
				if (Object.hasOwn(watched, key)) return Reflect.get(watched, key);
				const value: unknown = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}),
	};
}

/** The SDK is told the input ended when Conduit closes it, and gives it up when its CLI is gone. */
const watchInput = (
	prompt: AsyncIterable<SDKUserMessage>,
	closed: () => void,
	givenUp: () => void,
): AsyncIterable<SDKUserMessage> => ({
	[Symbol.asyncIterator]: () => {
		const inputs = prompt[Symbol.asyncIterator]();
		return {
			next: async () => {
				const next = await inputs.next();
				if (next.done) closed();
				return next;
			},
			return: async () => {
				givenUp();
				await inputs.return?.();
				return { value: undefined, done: true };
			},
		};
	},
});
