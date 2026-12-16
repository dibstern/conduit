// Plain-word labels for RunExecution.tla charts (read with /statechart).
const fibers = (v) => Object.values(v.pc);
const callOpen = (v) =>
	fibers(v).some((pc) => pc === "calling" || pc === "returned");

export const title = "A provider control command, from commit to outcome";

export const state = (v) => {
	if (v.status === "pending") return "Waiting to be sent";
	if (v.status === "retryable_failed") return "Failed, will retry";
	if (v.status === "running")
		return fibers(v).includes("returned")
			? "Reply in, not yet recorded"
			: "Sent, waiting for the provider";
	const ended = {
		completed: "Done",
		failed: "Failed",
		cancelled: "Cancelled, project removed",
	}[v.status];
	return callOpen(v) ? `${ended} (a provider call is still open)` : ended;
};

export const group = (v) =>
	v.status === "pending" ||
	v.status === "running" ||
	v.status === "retryable_failed"
		? "In flight"
		: "Ended";
export const colors = { "In flight": "blue", Ended: "teal" };

export const step = (action, from, to) => {
	switch (action) {
		case "FiberPicksRow":
			return "a reactor fiber picks the row up";
		case "FiberClaimsRow":
			return to.status === "running" && to.attempt > from.attempt
				? "a fiber claims the row and calls the provider"
				: "the fiber's claim finds the row already taken";
		case "ProviderReplies":
			return "the provider replies";
		case "ControlWritesOutcome":
		case "LedgerWritesOutcome":
		case "LegacyWritesOutcome":
			if (
				to.outcomes === from.outcomes ||
				Object.keys(to.outcomes).length === Object.keys(from.outcomes).length
			)
				return "the fiber's outcome write finds the row already ended and writes nothing";
			return to.status === "completed"
				? "the fiber records success"
				: "the fiber records the failure";
		case "ControlGivesUp":
			return "a fiber gives up at the attempt cap";
		case "ProjectRemoved":
			return "the project is removed";
		case "SweepReadsRow":
			return "the removed-project sweep reads the row";
		case "SweepCancelsRow":
			return to.status === "cancelled" && from.status !== "cancelled"
				? "the removed-project sweep cancels the row"
				: "the sweep finds the row moved on";
		case "ProjectStartupRecovers":
			return to.status === "pending" && from.status === "running"
				? "the project's startup recovery puts the row back to waiting"
				: "the project's startup recovery leaves the row alone";
		case "Done":
			return null;
		default:
			return action;
	}
};
