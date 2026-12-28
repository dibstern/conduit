// Plain-words view of how a server stops under its Keeper: what the Keeper
// decided, what the server is doing, where one `conduit stop` stands, and
// whether the child processes live.
const keeper = (v) =>
	v.exit !== "none"
		? v.exit === "75"
			? "Exited 75, supervisor starts it again"
			: "Exited 0, stays stopped"
		: {
				none: "Serving",
				keep: "Restarting, keeping children",
				stop: "Stopping for good",
			}[v.decided];

const server = (v) => {
	if (v.killed) return "Killed by a second Ctrl-C";
	switch (v.phase) {
		case "serving":
			return v.request === "none" ? "Serving" : "Told to step down";
		case "steppingDown":
			return "Stepping down";
		case "rpcClosed":
		case "ocFinal":
		case "disposed":
			return "Releasing services";
		case "exited":
			return "Exited";
	}
	return v.phase;
};

const request = (v) =>
	({
		idle: "Not sent",
		awaiting: "Asked the Keeper, no reply yet",
		answered: "Told: Server stopped",
		failed: "Told: the server is restarting",
		interrupted: "Cut off before the reply",
		refused: "Refused, server already closing",
	})[v.rpc];

const children = (v) =>
	v.kidsKilled
		? "Runners, PTY host and OpenCode killed"
		: v.ocKilled
			? "OpenCode killed"
			: "Running";

export const title = "Server stop under its Keeper with one conduit stop";

export const state = (v) => ({
	Keeper: keeper(v),
	Server: server(v),
	"conduit stop": request(v),
	Children: children(v),
});

export const step = (action, from, to) => {
	switch (action) {
		case "Signal":
			return "the OS signals the Keeper";
		case "RpcAsks":
			return "conduit stop asks the Keeper to stop";
		case "KeeperReadsAsk":
			return to.decided === from.decided
				? "the Keeper has already decided"
				: "the Keeper decides to stop for good";
		case "DaemonHears":
			return to.request === "stop"
				? "the server is told to stop for good"
				: "the server is told to keep its children";
		case "RpcAnswers":
			return "conduit stop gets its reply";
		case "RpcRefused":
			return "conduit stop is refused";
		case "StepDownBegins":
			return "step-down starts";
		case "DisposeClosesRpc":
			return "the RPC sockets close";
		case "DisposeInstanceManager":
			return to.ocKilled ? "OpenCode is stopped" : "OpenCode is kept";
		case "DisposeServerLease":
			return to.kidsKilled
				? "runners and PTY host are killed"
				: "runners and PTY host are kept";
		case "Exits":
			return to.exit === "75"
				? "the server exits and the Keeper exits for a restart"
				: "the server exits and the Keeper exits for good";
		case "SecondInterrupt":
			return "a second Ctrl-C kills the server";
		case "Done":
			return "nothing more happens";
	}
	return action;
};
