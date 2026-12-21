// Plain-operator view of SteerPlacement for /statechart (Chart.cfg: one steer "s1").
export const title =
	"Where a steered message lands, and where its reply streams";

// Ordinal of the steer in the transcript, or 0 while the composer still holds it.
const steerAt = (v) =>
	Object.values(v.transcript).findIndex(
		(m) => m.role === "user" && m.who === "s1",
	) + 1;

export const state = (v) => {
	if (v.sent.length === 0) return "Answering the prompt";
	const at = steerAt(v);
	const read = v.heard === "s1";
	if (!at)
		return read
			? "Model read the steer, composer still holds it"
			: "Steer sent, model has not read it";
	if (v.writing !== 0 && v.writing < at)
		return read
			? "Steer shown, its answer streams above it"
			: "Steer shown before the model read it";
	return "Steer shown, reply streams under it";
};

export const group = (v) =>
	v.sent.length === 0 ? "prompt" : steerAt(v) ? "shown" : "composer";
export const colors = { prompt: "blue", composer: "yellow", shown: "teal" };

export const step = (action) => {
	switch (action) {
		case "YouSteer":
			return "you send a steer";
		case "ReplyHandled":
			return "Codex accepts the steer and conduit shows it";
		case "ModelReadsSteers":
			return "the model reads the steer";
		case "ModelWrites":
			return "the model writes more";
		case "EchoHandled":
			return "conduit handles the echo: shows the steer, starts its reply";
		case "OutputHandled":
			return "conduit stores the output";
		case "Done":
			return "nothing left to happen";
		default:
			return action;
	}
};
