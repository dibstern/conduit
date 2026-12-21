#!/usr/bin/env node
// Checks that the code still has the shape HeadMoveFiles.tla models.
// Run from the repo root: node .agents/skills/verify-persistence-history/anchors.mjs
// Each failed anchor names the model action it backs. A failure means the model
// may no longer describe the code: re-read the code, update the model, rerun it.
import { readFileSync } from "node:fs";

const FTL = "src/lib/domain/daemon/Layers/folder-timeline-layer.ts";
const SR = "src/lib/domain/project-services/Services/session-rewind.ts";
const SC = "src/lib/domain/project-services/Services/session-command.ts";
const SI = "src/lib/domain/project-services/Services/session-inbox.ts";
const DO = "src/lib/domain/daemon/Layers/daemon-orchestration-layer.ts";
const CS = "src/lib/persistence/effect/commit-and-signal.ts";

/** The text of top-level `const name =` or `export const name =` up to the next top-level const. */
const body = (file, name) => {
	const text = readFileSync(file, "utf8");
	const start = text.search(new RegExp(`^(export )?const ${name}\\b`, "m"));
	if (start < 0) return "";
	const rest = text.slice(start + 1);
	const end = rest.search(/^(export )?(const|function|type|interface) /m);
	return end < 0 ? rest : rest.slice(0, end);
};

/** Every needle appears, in this order. */
const inOrder = (text, needles) => {
	let at = 0;
	for (const needle of needles) {
		const found = text.indexOf(needle, at);
		if (found < 0) return false;
		at = found + needle.length;
	}
	return true;
};

const anchors = [
	{
		action: "KeepReceipt, DeleteF1, WriteF2, Journal (order)",
		code: `${FTL} writeRestore: keep, remove, checkout, then journal`,
		ok: inOrder(body(FTL, "writeRestore"), [
			"yield* keep(",
			"yield* remove(folder.directory, deletes(writes))",
			"yield* checkout(",
			"return yield* journal;",
		]),
	},
	{
		action: "StepFails -> RollBack*; TheBrowserDisconnects skips rollback",
		code: `${FTL} writeRestore: rollBack runs on typed failure only (Effect.tapError)`,
		ok: body(FTL, "writeRestore").includes(
			".pipe(Effect.tapError(() => rollBack(t, receipted)))",
		),
	},
	{
		action: "RollBackFolder, RollBackDropReceipt",
		code: `${FTL} rollBack: putBack(target -> what the check saw), then update-ref -d`,
		ok: inOrder(body(FTL, "rollBack"), [
			"putBack(t, folder.directory, folder.to, now.worktree)",
			'"update-ref", "-d", ref',
		]),
	},
	{
		action: "Owed (recovery skips journalled moves)",
		code: `${FTL} recoverStoreRestores: undoReceipt only when not journalled`,
		ok: inOrder(body(FTL, "recoverStoreRestores"), [
			"if (!(yield* journalled(sessionId, moveId)))",
			"yield* undoReceipt(",
		]),
	},
	{
		action: "RecoverFolder, RecoverDropReceipt",
		code: `${FTL} undoReceipt: putBack(target -> before), then update-ref -d`,
		ok: inOrder(body(FTL, "undoReceipt"), [
			"putBack(t, directory, kept.parent, kept.tree)",
			'"update-ref", "-d", ref',
		]),
	},
	{
		action: "TheDaemonStarts (recovery runs, journal = head.move_started)",
		code: `${DO}: folders.recoverRestores asks for a head.move_started row`,
		ok: inOrder(readFileSync(DO, "utf8"), [
			"folders.recoverRestores(",
			"type = 'head.move_started'",
		]),
	},
	{
		action: "Journal is the restore's last step; Land follows",
		code: `${SR} commitHeadMove: startHeadMove passed to restoreFiles, then landHeadMove`,
		ok: inOrder(body(SR, "commitHeadMove"), [
			"const start = startHeadMove(",
			"restoreFiles(sessionId, moveId, folders, start)",
			"inbox.landHeadMove(sessionId, started.move)",
		]),
	},
	{
		action:
			"YouCommitTheMove refused while a move is journalled but not landed",
		code: `${SC} admitSessionCommand: headMoving refuses first`,
		ok: body(SC, "admitSessionCommand").includes(
			'if (facts.headMoving) return "head_move_in_progress";',
		),
	},
	{
		action: "RollForward (startup lands started, never-moved moves)",
		code: `${SI}: startup danglingHeadMoves -> landHeld -> finishHeadMove`,
		ok: inOrder(readFileSync(SI, "utf8"), [
			"danglingHeadMoves(eventStore.projectId)",
			"landHeld(sessionId, move)",
			"const landHeld = (",
			"yield* finishHeadMove(sessionId, move)",
		]),
	},
	{
		action: "Journal is one atomic, uninterruptible step",
		code: `${CS} write: Effect.uninterruptible`,
		ok: /const write = [\s\S]{0,400}Effect\.uninterruptible\(/.test(
			readFileSync(CS, "utf8"),
		),
	},
	{
		action: "MoveFor (a different plan gets a different move id)",
		code: `${SR} planHeadMove: the move id hashes each folder's plan key`,
		ok: inOrder(body(SR, "planHeadMove"), ["key", ".slice(0, 32)"]),
	},
];

let failed = 0;
for (const { action, code, ok } of anchors) {
	if (!ok) failed++;
	console.log(`${ok ? "ok   " : "DRIFT"}  ${code}\n       model: ${action}`);
}
console.log(
	failed === 0
		? "\nAll anchors hold: the model's shape matches the code."
		: `\n${failed} anchor(s) drifted: update HeadMoveFiles.tla to the code before trusting a pass.`,
);
process.exit(failed === 0 ? 0 : 1);
