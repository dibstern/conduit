// Plain-operator view of SessionStatus for /statechart.
export const title =
	"Is this session busy? The run, and what the browser shows";

export const state = (v) => ({
	Run:
		v.run === "open"
			? v.retrying
				? "Run open, provider retrying"
				: "Run open"
			: v.alive
				? "No run"
				: "Provider dead",
	Browser: v.view.working ? "Shows working" : "Shows idle",
});

export const group = (v) => (v.run === "open" ? "busy" : "idle");
export const colors = { busy: "orange", idle: "teal" };

export const step = (action, from, to) => {
	switch (action) {
		case "YouSend":
			return "you press send";
		case "DaemonAccepts":
			return to.run === "open" && from.run !== "open"
				? "the daemon starts a run"
				: "the daemon queues the send";
		case "DaemonRefuses":
			return "the daemon refuses the send";
		case "QueueDrains":
			return "the queued send starts";
		case "ProviderRetries":
			return "the provider retries";
		case "ProviderProgresses":
			return "the provider recovers";
		case "RunEnds":
			return "the run ends";
		case "ProviderDies":
			return "the provider dies";
		case "ConduitSettlesDeadRuns":
			return "conduit ends the dead run";
		case "ChildStarts":
			return "a subagent starts";
		case "ChildEnds":
			return "the subagent ends";
		case "StaleSweep":
			return "the stale sweep runs";
		case "StrandedChildSweep":
			return "the stranded-child sweep idles the child";
		case "RowArrives":
			return "the session row reaches the browser";
		case "YouReconnect":
			return "you reconnect";
		case "Done":
			return "nothing left to happen";
		default:
			return action;
	}
};
