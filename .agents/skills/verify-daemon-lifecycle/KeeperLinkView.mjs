// Plain-words view of the Keeper link: each Keeper, the Daemon Generation it
// spawned, who holds the store, and where a new connection would land.
const generation = (v, k) => {
	const g = v.gen[k];
	if (g === "serving") return v.heard[k] ? "Serving" : "Ready, port not heard";
	return {
		none: "Not started",
		warming: "Warming up",
		warmed: "Warmed, waiting for takeOver",
		takingOver: "Taking the server lease",
		holding: "Holding the store, starting",
		down: "Stepping down",
		exited: "Exited",
	}[g];
};

const keeper = (v, k) =>
	({
		off: "Not started",
		running: v.held[k] ? "Running, holding a connection" : "Running",
		exited: "Exited",
		killed: "Killed",
	})[v.keeper[k]];

const endpoint = (v, e) => {
	const k = v.owner[e];
	if (k === "none") return "Refused";
	return v.keeper[k] === "running"
		? `Accepted by ${k}`
		: "Refused (stale socket)";
};

export const title = "The Keeper and its Daemon Generation";

export const state = (v) => ({
	"Keeper k1": keeper(v, "k1"),
	"Generation k1": generation(v, "k1"),
	"Keeper k2": keeper(v, "k2"),
	"Generation k2": generation(v, "k2"),
	Store: v.store.length === 0 ? "Free" : `Held by ${v.store.join(" and ")}`,
	"Main port": endpoint(v, "main"),
	"CLI socket": endpoint(v, "cli"),
});

export const step = (action, from, to) => {
	switch (action) {
		case "KeeperStarts":
			return Object.keys(to.keeper).some(
				(k) => from.keeper[k] === "off" && to.keeper[k] === "exited",
			)
				? "a second Keeper finds the socket live and exits 1"
				: "a Keeper binds the CLI socket and spawns a daemon";
		case "Warms":
			return "the daemon warms up";
		case "TakesOver":
			return "the Keeper sends takeOver";
		case "TakesLease":
			return to.store.length > from.store.length
				? "the daemon takes the server lease"
				: "the lease is held, so the daemon fails";
		case "Serves":
			return "the daemon sends serving";
		case "Listens":
			return "the Keeper binds the port and answers listening";
		case "Connects":
			return "a client connects";
		case "Flushes":
			return "the Keeper passes held connections on";
		case "StepsDown":
			return "the daemon steps down";
		case "Exits":
			return "the daemon exits";
		case "KeeperExits":
			return "the Keeper exits with its child's code";
		case "KeeperKilled":
			return "the Keeper is killed";
	}
	return action;
};
