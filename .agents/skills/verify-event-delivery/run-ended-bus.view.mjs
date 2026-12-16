// Plain-words view of RunEndedBus: does every finished run get its handoff
// receipt when the receipt writer falls behind the event bus?
export const title = "Handoff receipts from the session event bus";

const list = (xs) => (xs.length === 0 ? "none" : [...xs].sort().join(", "));

export const state = (v) => {
	const lost = v.published.filter(
		(r) =>
			!v.handled.includes(r) &&
			v.consumer !== r &&
			!Object.values(v.queue).some((e) => e.kind === "runEnded" && e.run === r),
	);
	const writer =
		v.consumer === "idle" ? "writer idle" : `writing receipt ${v.consumer}`;
	const queued = Object.keys(v.queue).length;
	return `ended: ${list(v.published)}; receipted: ${list(v.handled)}; ${writer}; ${queued} queued${lost.length ? `; lost: ${list(lost)}` : ""}${v.gap ? "; gap noticed" : ""}`;
};

export const step = (action) =>
	({
		RunEndPublished: "a run ends",
		OtherEventPublished: "another event commits",
		SubscriberTakes: "the receipt writer reads the next event",
		SubscriberRecords: "the receipt is written",
		SubscriberRecovers: "the writer re-reads finished runs",
		Done: null,
	})[action] ?? action;
