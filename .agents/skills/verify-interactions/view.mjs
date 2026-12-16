// Plain-words view of PermissionAnswer: what the card shows, what Claude is
// doing, and what conduit's daemon holds for one permission prompt.
const card = {
	none: "Not shown",
	pending: "Shown, unanswered",
	allow: "Settled: Allow",
	reject: "Settled: Deny",
};

const claude = {
	none: "Not asked yet",
	open: "Waiting for an answer",
	allow: "Got Allow",
	reject: "Got Deny",
	failed: "Told the prompt failed",
	aborted: "Turn stopped",
};

const daemon = (v) => {
	switch (v.fiber) {
		case "none":
			return v.toDaemon.length > 0
				? "Has unread runner messages"
				: "Holds nothing";
		case "asking":
		case "registering":
			return "Recording the prompt";
		case "awaiting":
			return v.mem === "live"
				? "Holding the prompt"
				: "Waiting, prompt forgotten";
		case "exitRead":
		case "exitCommit":
			return "Writing its own Deny";
		case "done":
			return "Finished with the prompt";
	}
	return v.fiber;
};

export const title = "One permission prompt from a Claude session";

export const state = (v) => ({
	Card: card[v.row],
	Claude: claude[v.runner],
	Daemon: daemon(v),
});

export const step = (action, from, to) => {
	switch (action) {
		case "RunnerAsks":
			return "Claude asks for permission";
		case "ProviderAborts":
			return "the user stops the turn";
		case "RunnerReleases":
			return "the runner withdraws the prompt";
		case "RunnerSettlesFailure":
			return "the runner hears the prompt failed";
		case "OutboxDelivers":
			return "the answer is sent to Claude";
		case "DaemonStartsAsk":
		case "AskCommits":
		case "AskRegisters":
			return "the daemon records the prompt";
		case "DaemonFiberWakes":
			return "the daemon sees the prompt settled";
		case "DaemonGetsResolve":
			return "the daemon hears Claude got the answer";
		case "DaemonGetsCancel":
			return "the daemon hears the prompt was withdrawn";
		case "ExitReads":
			return "the daemon checks the card";
		case "ExitCommits":
			return to.row !== from.row
				? "the daemon writes Deny over the card"
				: "the daemon finishes";
		case "BrowserAnswers":
			return to.browser === "accepted"
				? "the user clicks Allow"
				: "the user's late click is refused";
		case "TimeoutSnapshots":
		case "TimeoutCommits":
		case "TimeoutRemoves":
		case "TimeoutFailsWaiter":
			return "the prompt times out";
		case "DaemonRestarts":
			return "the daemon restarts";
	}
	return action;
};
