/**
 * The host's native queries (CONTRACT 6.1): the one its payload runs, and the querySeq each ran
 * under. A surviving host keeps them across daemon reconnects.
 */
export const makeRunnerQueries = (onEnd: (asked: boolean) => void) => {
	let seq = 0;
	let current: object | undefined;
	let live = false;
	const seqs = new WeakMap<object, number>();
	const ended = (query: object, asked: boolean) => {
		if (query !== current || !live) return;
		live = false;
		onEnd(asked);
	};
	return {
		seq: () => seq,
		seqOf: (query: object | undefined) =>
			query === undefined ? seq : (seqs.get(query) ?? seq),
		isReplaced: (query: object | undefined) =>
			query !== undefined && query !== current,
		started: (query: object) => {
			if (query === current) return;
			if (current) {
				// Before the raise: the old query's end is its last fact, on its own label (8.3).
				ended(current, true);
				seq++;
			}
			current = query;
			live = true;
			seqs.set(query, seq);
		},
		/** A query's end counts once, and only while no other has replaced it (8.3). */
		ended,
	};
};
