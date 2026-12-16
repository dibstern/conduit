// Plain-words view of FeedGrants: has the server recorded which session the
// tab is viewing, and is the feed for that session live?
export const title = "The open session's feed on one page's control socket";

const feed = (p) =>
	({
		off: "closed",
		opening: "feed subscribing",
		live: "feed live",
		ended: "feed ended, retrying",
	})[p] ?? p;

export const state = (v) => {
	const view =
		v.selected === v.want
			? "Server shows this session"
			: Object.keys(v.pending).length === 0
				? "Server kept an older session"
				: "View not recorded yet";
	const drawer =
		v.phase.child === "off"
			? ""
			: `; drawer feed ${feed(v.phase.child).replace("feed ", "")}`;
	return `${view}: ${feed(v.phase.sel)}${drawer}`;
};

export const group = (v) =>
	v.phase.sel === "live" && v.selected === v.want ? "settled" : "moving";
export const colors = { settled: "teal", moving: "yellow" };

export const step = (action, from, to) => {
	switch (action) {
		case "UserSelects":
			return "you open another session";
		case "ServerSelects":
			return to.selected === to.want
				? "the server records the view"
				: "the server records an older view";
		case "FeedSubscribes":
			return to.phase.sel === "ended" || to.phase.child === "ended"
				? "the server refuses the feed (no grant)"
				: "the server opens the feed";
		case "SuperviseRestarts":
			return "the page retries after a back-off";
		case "UserOpensDrawer":
			return "you open a subagent in the drawer";
		case "Done":
			return null;
	}
	return action;
};
