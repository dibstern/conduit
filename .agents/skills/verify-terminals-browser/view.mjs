// Plain-words view of ServerGate: who holds the port, what the Run Ledger
// says, and where one browser request stands.
const holder = {
	Server: "The session's Server",
	Other: "Another process",
	Nobody: "Nobody",
};

const request = (v) => {
	if (v.conn === "refused") return "Connection refused";
	if (v.conn !== "vouched") return "Tab asks to connect";
	const r = v.req.r1;
	const saw = v.saw.r1;
	switch (r) {
		case "idle":
			return "Connected, no request yet";
		case "scan":
			return "Checking the request";
		case "decide":
			return saw.listed && saw.holder === "Server"
				? "Check saw the Server"
				: "Check saw no Server";
		case "connecting":
			return "Opening upstream";
		case "opened":
			return "Upstream open, peer unread";
		case "refused":
			return "Refused (403)";
		case "failed":
			return "Nothing listening (502)";
		case "dropped":
			return "Dropped, peer was not the Server";
		case "sent":
			return v.peer.r1 === "Server"
				? "Reached the Server"
				: "Reached another process";
	}
	return r;
};

export const title = "One Browser Tab request to a session Server";

export const state = (v) => ({
	Port: holder[v.port],
	Ledger: v.listed ? "Lists the Server" : "Forgot the Server",
	Request: request(v),
});

export const step = (action, from, to) => {
	switch (action) {
		case "ServerStops":
			return "the Server stops listening";
		case "ServerListensAgain":
			return "the Server listens again";
		case "OtherTakesPort":
			return "another process takes the port";
		case "OtherStops":
			return "the other process stops";
		case "LedgerForgets":
			return "the port watcher drops the Server";
		case "LedgerRecords":
			return "the port watcher records the Server";
		case "ConnReadsLedger":
		case "ConnScans":
			return "conduit checks the Server";
		case "ConnDecides":
			return to.conn === "vouched"
				? "the connect check passes"
				: "the connect check fails";
		case "ReqReadsLedger":
			return "the page sends a request";
		case "ReqScans":
			return "conduit scans the port's listener";
		case "ReqDecides":
			return to.req.r1 === "connecting"
				? "the check passes"
				: "the check fails";
		case "ReqConnects":
			return to.req.r1 === "failed"
				? "the connect is refused"
				: "the kernel hands the connection to the port's holder";
		case "ReqChecksPeer":
			return to.req.r1 === "sent"
				? "the peer is the Server"
				: "the peer is someone else";
	}
	return action;
};
