// Plain-words view of waking detached projects: what the wake loop is doing
// and whether project p1 has a wake on the way.
const loop = (v) => {
	if (v.loop === "idle") return "Wake loop idle";
	const who = v.loop === "p1" ? "p1" : "another project";
	return v.stage === "build"
		? `Building ${who} (routing lock held)`
		: `Opening ${who}`;
};

const p1 = (v) => {
	if (v.attached.p1) return "Pipeline attached";
	const queued = Object.values(v.queue).includes("p1");
	if (!v.waking.p1) return v.held.p1 ? "Events held, no wake" : "Quiet";
	if (queued) return "Wake queued";
	if (v.loop === "p1") return "Being opened";
	return "Marked waking, nothing queued";
};

export const title = "Waking a project that has no browser tab open";

const browser = (v) =>
	Object.values(v.rpc).includes("waiting")
		? "A browser request waits for the lock"
		: "No browser request waiting";

export const state = (v) => ({
	"Wake loop": loop(v),
	"Project p1": p1(v),
	Browser: browser(v),
});

export const step = (action, from, to) => {
	switch (action) {
		case "EventArrives":
			return "an OpenCode event arrives";
		case "LoopTakes":
			return "the loop takes the next wake";
		case "LoopChecks":
			return "the folder check passes";
		case "LoopEntersGeneration":
			return "the loop asks for the project's services";
		case "BuildFinishes":
			return "the services finish building";
		case "StartAttaches":
			return "the project starts and attaches";
		case "OpenFailsEarly":
		case "BuildFails":
			return "the open fails";
		case "Detaches":
			return "the project closes";
		case "RpcArrives":
			return "a browser asks for an open project";
		case "RpcServed":
			return "the browser request is served";
	}
	return action;
};
