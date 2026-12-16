// Plain-words view of the foreground server's shutdown: what the server is
// doing, where one `conduit stop` stands, and whether the child processes live.
const server = (v) => {
	switch (v.phase) {
		case "running":
			return v.signal === "none" ? "Serving" : "Asked to shut down";
		case "begun":
			return "Shutting down, intent not read";
		case "read":
		case "requested":
			return v.mode === "stop"
				? "Shutting down to stop"
				: "Shutting down to restart";
		case "rpcClosed":
		case "ocFinal":
		case "disposed":
			return v.mode === "stop"
				? "Releasing services to stop"
				: "Releasing services to restart";
		case "exited":
			return v.exit === "75"
				? "Exited 75, supervisor starts it again"
				: "Exited 0, stays stopped";
	}
	return v.phase;
};

const request = (v) =>
	({
		idle: "Not sent",
		flagSet: "Stop recorded, no reply yet",
		answered: "Told: Server stopped",
		interrupted: "Cut off before the reply",
		refused: "Refused, server already closing",
	})[v.rpc];

const children = (v) =>
	v.kidsKilled
		? "Runners, PTY host and OpenCode killed"
		: v.ocKilled
			? "OpenCode killed"
			: "Running";

export const title = "Foreground server shutdown with one conduit stop";

export const state = (v) => ({
	Server: server(v),
	"conduit stop": request(v),
	Children: children(v),
});

export const step = (action, from, to) => {
	switch (action) {
		case "Sigterm":
			return "the OS sends SIGTERM";
		case "RpcSetsFlag":
			return "conduit stop records a full stop";
		case "RpcAnswers":
			return "conduit stop gets its reply";
		case "RpcSignals":
			return "the reply wakes shutdown as a stop";
		case "RpcRefused":
			return "conduit stop is refused";
		case "TeardownBegins":
			return "shutdown starts";
		case "TeardownReads":
			return to.mode === "stop"
				? "shutdown sees a full stop"
				: "shutdown sees no full stop";
		case "TeardownRequests":
			return "shutdown saves its settings";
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
				? "the process exits for a restart"
				: "the process exits for good";
		case "Done":
			return "nothing more happens";
	}
	return action;
};
