// Plain-words view of QuestionAnswering: what one tab shows for the async question and the
// blocking one, and whether the draft parked in the composer is still there.
const outcome = {
	answered: "Answered",
	declined: "Dismissed",
	closed: "Closed",
};

const question = (v, r) => {
	const shown = v.rows.includes(r);
	const server = v.server[r];
	if (server === "unasked") return "Not asked";
	if (server === "pending") {
		if (!shown) return "Asked, not shown yet";
		if (v.outstanding[r] > 0) return "Answer sent, waiting";
		if (v.records[r] !== "") return "Answer typed";
		return r === "q1" && v.form[r] === "strip"
			? "Waiting as a strip"
			: "Asking";
	}
	return shown ? `${outcome[server]}, still shown` : outcome[server];
};

const composer = (v) => {
	if (v.draft !== "a") return "Parked draft lost";
	if (v.serverDraft !== "a") return "Parked draft lost on the server";
	return "Parked draft kept";
};

// What the transcript has received; whether it reads as open or answered depends on the code.
const transcript = (v) => {
	const parts = [
		v.msgIn.q1.includes("result") && "async result",
		v.msgIn.q1.includes("followup") && "async follow-up",
		v.msgIn.q2.includes("result") && "blocking result",
	].filter(Boolean);
	return parts.length ? `Has ${parts.join(", ")}` : "Nothing yet";
};

export const title = "Answering questions in one tab";

export const state = (v) => ({
	"Async question": question(v, "q1"),
	"Blocking question": question(v, "q2"),
	Composer: composer(v),
	Transcript: transcript(v),
	Turn: v.pinned ? "Held open by Q&A" : "Not held",
});

export const step = (action) => {
	switch (action) {
		case "Ask":
			return "the agent asks";
		case "RowArrives":
			return "the question appears";
		case "Elsewhere":
			return "another tab or the agent settles it";
		case "ServerTakes":
			return "the server takes the answer";
		case "ResolvedArrives":
			return "the question leaves";
		case "Reconnect":
			return "the connection drops and comes back";
		case "MessageArrives":
			return "the transcript updates";
		case "ReaderTypes":
			return "you type an answer";
		case "SetForm":
			return "you expand or fold the strip";
		case "SendAnswer":
			return "you answer or dismiss";
		case "ReplyArrives":
			return "the answer's reply comes back";
		case "SendAsMessage":
			return "you send it as a message instead";
		case "MessageAdmitted":
			return "the server takes the message";
		case "MessageReplyArrives":
			return "the message send settles";
		case "DraftPushArrives":
			return "the server's draft reaches the tab";
		case "Done":
			return null;
	}
	return action;
};
