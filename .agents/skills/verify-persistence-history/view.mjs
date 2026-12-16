// Plain-words view of HeadMoveFiles for /statechart.
const filesWord = (f) =>
	f.F1 === "b" && f.F2 === "b"
		? "files as before"
		: f.F1 === "t" && f.F2 === "t"
			? "files moved"
			: "files half moved";

const headWord = (v) =>
	v.moved.length > 0
		? "Head moved"
		: v.started.length > 0
			? "move journalled"
			: "Head not moved";

export const title = "Head move with files: restore, journal, crash recovery";

export const state = (v) => {
	if (v.mode === "down") return "Daemon down";
	if (v.mode === "recovering") return "Daemon restarting";
	if (v.pc === "rollback") return "Rolling back";
	if (v.pc !== "idle") {
		if (["checked", "keep1", "keep2"].includes(v.pc))
			return "Checking, keeping receipts";
		if (v.pc === "journal") return `Move journalled, landing`;
		return `Writing files (${filesWord(v.files)})`;
	}
	return `Idle: ${headWord(v)}, ${filesWord(v.files)}`;
};

export const group = (v) =>
	v.mode !== "up"
		? "restart"
		: v.pc === "idle"
			? "settled"
			: v.pc === "rollback"
				? "rollback"
				: "moving";

export const colors = {
	restart: "orange",
	settled: "teal",
	rollback: "pink",
	moving: "blue",
};

export const step = (action, from, to) => {
	switch (action) {
		case "YouCommitTheMove":
			return "you commit the move";
		case "KeepReceipt":
			return "a folder's receipt is kept";
		case "DeleteF1":
			return "planned deletes run";
		case "WriteF2":
			return "planned writes run";
		case "Journal":
			return "the move is journalled started";
		case "Land":
			return "the Head lands";
		case "StepFails":
			return to.pc === "idle"
				? "the check or first receipt fails"
				: "a restore step fails";
		case "RollBackFolder":
			return "a folder is put back";
		case "RollBackDropReceipt":
			return "a receipt is dropped";
		case "RollBackDone":
			return "the move is refused";
		case "TheBrowserDisconnects":
			return "the browser disconnects";
		case "TheDaemonDies":
			return "the daemon dies";
		case "TheDaemonStarts":
			return "the daemon starts";
		case "RecoverFolder":
			return "an unjournalled folder is put back";
		case "RecoverDropReceipt":
			return "an unjournalled receipt is dropped";
		case "RollForward":
			return "a journalled move lands";
		case "StartupDone":
			return "startup finishes";
		case "Done":
			return null;
		default:
			return action;
	}
};
