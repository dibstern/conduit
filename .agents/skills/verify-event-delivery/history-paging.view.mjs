// Plain-words view of HistoryPaging: you sit at the top of a transcript and
// wait for older messages while the session may still be streaming.
export const title = "Loading older messages at the top of the transcript";

export const state = (v) => {
	const pages =
		v.loaded === 0
			? "no older pages yet"
			: `${v.loaded} older page${v.loaded > 1 ? "s" : ""} shown`;
	const run = v.streaming ? "run streaming" : "run finished";
	const req =
		v.page === "idle"
			? "idle"
			: v.crossedRemove
				? "page in flight, a row was removed"
				: v.crossedTail
					? "page in flight, a live update landed"
					: "page in flight";
	const rewound = v.removals > 0 ? " (after the rewind)" : "";
	return `${pages}; ${run}; ${req}${v.resurrected ? "; removed row shown again" : ""}${rewound}`;
};

export const step = (action, from, to) => {
	switch (action) {
		case "LoaderRequestsPage":
			return "the history loader asks for an older page";
		case "StreamEnvelope":
			return "a live update arrives";
		case "RemoveEnvelope":
			return "a rewind removes a shown row";
		case "PageReturns":
			return to.loaded > from.loaded
				? "the page arrives and is shown"
				: "the page arrives and is thrown away";
		case "RunEnds":
			return "the run finishes";
		case "Done":
			return null;
	}
	return action;
};
