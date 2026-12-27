// Plain-words view of a Replace: the Keeper's serving and candidate generations,
// each generation's state, who holds the store, and where a new connection lands.
const words = {
	none: "Not started",
	warming: "Warming up",
	warmed: "Warmed",
	takingOver: "Taking the server lease",
	holding: "Holding the store, starting",
	binding: "Sent serving, waiting for listening",
	serving: "Serving",
	down: "Stepping down",
	exited: "Exited",
};

const generation = (v, g) => {
	const told = v.told[g - 1];
	const state = words[v.gen[g - 1]];
	return told === "none" ? state : `${state} (told ${told})`;
};

const keeper = (v) => {
	if (v.keeper !== "running") return `Exited ${v.keeper.slice(4)}`;
	if (v.decision !== "none") return `Running, decided ${v.decision}`;
	return v.backoff ? "Running, waiting out a backoff" : "Running";
};

// A Replace's first step: a candidate, or a self-update when the Keeper's files changed.
const starts = (to, what) =>
	to.decision === "none"
		? what
		: `${what}, but the Keeper's own files changed, so it steps down to update itself`;

const mainPort = (v) => {
	if (!v.bound) return v.opened ? "Refused" : "Not bound yet";
	if (v.candidate !== 0 && v.warmed) return "Held for the candidate";
	return v.serving === 0 ? "Held" : `Routed to generation ${v.serving}`;
};

export const title = "A Replace under one Keeper";

export const state = (v) => ({
	Keeper: keeper(v),
	"Serving generation": v.serving === 0 ? "None" : String(v.serving),
	Candidate:
		v.candidate === 0
			? "None"
			: `${v.candidate}${v.queued ? ", another queued" : ""}`,
	...Object.fromEntries(
		v.gen.map((_, i) => [`Generation ${i + 1}`, generation(v, i + 1)]),
	),
	Store: v.store.length === 0 ? "Free" : `Held by ${v.store.join(" and ")}`,
	"Main port": mainPort(v),
});

export const step = (action, from, to) => {
	switch (action) {
		case "Warms":
			return "a generation warms up";
		case "TakesLease":
			return to.store.length > from.store.length
				? "the generation takes the server lease"
				: "the lease is held, so the generation fails its start";
		case "Serves":
			return "the generation sends serving";
		case "StepsDown":
			return "a generation steps down";
		case "Exits":
			return "a generation exits";
		case "Crashes":
			return to.backoff && !from.backoff
				? "the serving generation crashes; the Keeper waits out a backoff"
				: "a generation crashes";
		case "AsksReplace":
			return to.queued
				? "a replace is asked for and queued"
				: starts(to, "a replace is asked for");
		case "AsksStop":
			return "`conduit stop` asks the Keeper to stop";
		case "Signal":
			return "the Keeper gets SIGTERM or SIGINT";
		case "KeeperHearsWarmed":
			return "the Keeper hears warmed and holds new connections";
		case "KeeperSendsTakeOver":
			return to.candidate === 0 || to.gen[from.candidate - 1] === "exited"
				? "the Keeper kills the candidate"
				: "the Keeper sends takeOver";
		case "WarmUpDeadline":
			return "the warm-up deadline kills the candidate";
		case "StepDownDeadline":
			return "the step-down deadline SIGKILLs the old generation";
		case "Listens":
			return "the Keeper binds the port and answers listening";
		case "ReplaceEnds":
			if (to.keeper !== "running")
				return "the Replace ends with no generation; the Keeper exits";
			return to.backoff
				? "the Replace ends with no generation; the Keeper waits out a backoff"
				: "the Replace ends; the old generation keeps serving";
		case "RunsQueued":
			return starts(to, "the queued replace starts");
		case "Restarts":
			return starts(
				to,
				"the backoff ends and the Keeper restarts the generation",
			);
		case "HoldCap":
			return "the hold cap closes the held connections";
		case "Connects":
			return "a client connects";
	}
	return action;
};
