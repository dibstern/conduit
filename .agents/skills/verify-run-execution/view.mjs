// Plain-word labels for RunExecution.tla charts (read with /statechart).
const fibers = (v) => Object.values(v.pc);
const callOpen = (v) =>
	fibers(v).some((pc) => pc === "calling" || pc === "returned");
// The generated `status` column (migration 0122): a claim past the last settled
// transmission reads as running.
const status = (v) =>
	["pending", "retryable_failed"].includes(v.recorded) && v.attempt > v.settled
		? "running"
		: v.recorded;
// TLC sequences may arrive as arrays or index-keyed objects.
const count = (o) => Object.keys(o).length;
const open = (v) =>
	["pending", "running", "retryable_failed"].includes(status(v));

export const title = "A provider control command, from commit to outcome";

export const state = (v) => {
	const s = status(v);
	if (s === "pending") return "Waiting to be sent";
	if (s === "retryable_failed") return "Failed, will retry";
	if (s === "running")
		return fibers(v).includes("returned")
			? "Reply in, not yet recorded"
			: "Sent, waiting for the provider";
	const ended = {
		completed: "Done",
		failed: "Failed",
		cancelled: "Cancelled, project removed",
	}[s];
	return callOpen(v) ? `${ended} (a provider call is still open)` : ended;
};

export const group = (v) => (open(v) ? "In flight" : "Ended");
export const colors = { "In flight": "blue", Ended: "teal" };

export const step = (action, from, to) => {
	switch (action) {
		case "FiberPicksRow":
			return "a reactor fiber picks the row up";
		case "FiberClaimsRow":
			return to.attempt > from.attempt
				? "a fiber claims the row and calls the provider"
				: "the fiber's claim finds the row already taken";
		case "ProviderReplies":
			return "the provider replies";
		case "LegacyReadsGate":
			return to.removed
				? "the fiber reads the project gate: removed"
				: "the fiber reads the project gate: served";
		case "ControlWritesOutcome":
		case "LedgerWritesOutcome":
		case "LegacyWritesOutcome":
		case "LegacyRefuses":
			if (count(to.outcomes) === count(from.outcomes))
				return "the fiber's outcome write finds the row already ended and writes nothing";
			if (!open(from))
				return "the fiber appends a second outcome to a row that already ended";
			if (action === "LegacyRefuses")
				return "the fiber refuses the row, project removed";
			return status(to) === "completed"
				? "the fiber records success"
				: "the fiber records the failure";
		case "ControlGivesUp":
			return "a fiber gives up at the attempt cap";
		case "ProjectRemoved":
			return "the project is removed";
		case "SweepReadsRow":
			return "the removed-project sweep reads the row";
		case "SweepCancelsRow":
			return count(to.outcomes) > count(from.outcomes)
				? "the removed-project sweep cancels the row"
				: "the sweep finds the row moved on";
		case "Done":
			return null;
		default:
			return action;
	}
};
