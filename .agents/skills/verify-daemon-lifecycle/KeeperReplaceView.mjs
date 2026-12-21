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

const keeper = (v) =>
	v.keeper === "running"
		? v.decision === "none"
			? "Running"
			: `Running, decided ${v.decision}`
		: `Exited ${v.keeper.slice(4)}`;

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
			return "a generation crashes";
		case "AsksReplace":
			return to.queued
				? "a replace is asked for and queued"
				: "a replace is asked for";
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
			return to.keeper === "running"
				? "the Replace ends; the old generation keeps serving"
				: "the Replace ends with no generation; the Keeper exits";
		case "RunsQueued":
			return "the queued replace starts";
		case "Connects":
			return "a client connects";
	}
	return action;
};
