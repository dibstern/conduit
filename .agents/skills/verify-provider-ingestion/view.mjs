// Plain-words view of OpenCodeIngestion: is the event stream up, and is the
// session's stored history being repaired from OpenCode's REST history?
export const title =
	"One OpenCode session: live events and the history repair after a reconnect";

const connection = (v) =>
	v.sse === "open"
		? "stream up"
		: v.connected
			? "stream down, health still says connected"
			: "stream down";

const repair = (v) => {
	if (v.synced) return "in sync with OpenCode";
	switch (v.bf) {
		case "queued":
			return "repair waiting to start";
		case "fetching":
		case "fetched":
			return "repair reading OpenCode history";
		case "applied":
			return "repair saved, checking it";
		default:
			return v.sweep ? "repair about to start" : "repair stopped";
	}
};

export const state = (v) => ({ connection: connection(v), history: repair(v) });

export const group = (v) => (v.synced ? "synced" : "repairing");
export const colors = { synced: "teal", repairing: "yellow" };

export const step = (action, from, to) => {
	switch (action) {
		case "Drop":
			return "the stream ends";
		case "ForeignDrop":
			return "a foreign abort ends the stream";
		case "Reopen":
			return from.connected
				? "the stream reopens [no connected notice]"
				: "the stream reopens";
		case "DeliverConn":
			return "conduit handles the reconnect";
		case "Sweep":
			return "the reconnect step queues a repair";
		case "BfBegin":
			return "the repair starts";
		case "BfFetch":
			return "OpenCode returns the history";
		case "BfApply":
			if (to.bf === "applied") return "the snapshot is saved";
			if (to.bf === "queued") return "the snapshot is stale [retry]";
			return "the snapshot is stale [budget spent]";
		case "BfCheck":
			if (to.synced) return "the saved snapshot checks complete";
			if (to.bf === "queued") return "an event arrived since [retry]";
			return "an event arrived since [budget spent]";
		case "Emit":
			return "OpenCode sends an event";
		case "DeliverEvent":
			return "conduit queues the event behind the session's last one";
		case "LiveStart":
			return "the event starts saving";
		case "LiveApply":
			return from.bf === "idle" && to.bf === "queued"
				? "a live event saves and queues a repair"
				: "a live event saves";
		default:
			return null;
	}
};
