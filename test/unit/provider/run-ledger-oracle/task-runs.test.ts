/**
 * conduit-test-hyx7k.4: the Run Ledger owns Task Runs from Claude evidence (8.3).
 *
 * Failure modes, written before the code (epic F1-F14, then the ones this ticket adds):
 * - F1  a run shows different states on two surfaces: the ledger's view is the one Task Run state;
 *       Session Activity reads it (session-activity tests). Covered here only as N8.
 * - F2  an ended run reopens: "no ended run reopens" after every generated step.
 * - F3  a real outcome is overwritten: "a real outcome never changes" after every generated step.
 * - F4  a fact the provider says twice changes state or writes events: the generated "repeat" step
 *       says an earlier frame twice and the second must write nothing; "restart" refolds and must
 *       change nothing.
 * - F5  an unchanged task list writes events: "repeat" says lists twice too.
 * - F6  a run ends lost without a reason: every lost run names one of the ledger's reasons.
 * - F7  the Restart Note misfires (T1-T9).
 * - F8  the wake Run's start limits: out of scope here (.10).
 * - F9  the alarm fires while a runner's tasks are Unknown: no off-list loss while the trace's
 *       model holds the runner Unknown, and alarmAt omits its runs (the unit case).
 * - F10 a process dies while Stopping: K5.
 * - F11 the session reads working with only paused, ambient or monitoring runs, or idle while a work
 *       run is open: session-activity-view tests.
 * - F12 the order the provider reports a run's outcome and other facts in changes its final outcome:
 *       the shuffle property.
 * - F13 the launch row shows the tool input's description: the run keeps the provider's (unit).
 * - F14 a nested run is missing from its parent's counts: the run names its parent run (unit).
 * New:
 * - N1  task_started without run_id opens a run.
 * - N2  a late started (a run id below the task's latest held) opens a run.
 * - N3  a frame without run_id touches a run other than its task's latest.
 * - N4  updated opens a run the ledger does not hold.
 * - N5  a paused run's off-list alarm fires.
 * - N6  a list naming a checking run leaves it checking.
 * - N7  a retired runner's runs stay open.
 * - N8  a task shows twice, or a list entry that names no run shows as a task.
 * - N9  a deadline fires in the entry that opened it.
 * - N10 the first Known list after Unknown keeps a stale deadline, so a lagging list ends a run
 *       at once.
 * - N11 a restart changes the view.
 * - N12 a confirm given before a run joined, was renamed on or left the list still destroys it:
 *       plain-path's "a Task Run joining ... makes an earlier confirm stale".
 * Review round 1 (also written before the code):
 * - N13 a same-label reattach after a restart keeps its list Known, so a persisted alarm fires
 *       before the runner lists or confirms (D).
 * - N14 a runless entry for a task with an open run shows twice and arms its alarm (A).
 * - N15 a list and a start for one run lose facts, or a later list's ambient flag is ignored (B).
 * - N16 a repeated end, or a runless end with no run, writes events (C).
 * - N17 a pause without the provider's total loses its paused time (the pause clock).
 * Review round 2 (also written before the code):
 * - N18 a terminal task_updated drops the provider's paused total or description, so the ledger's
 *       measured pause wins over the provider's.
 * Revised rules (also written before the code):
 * - N19 a resume leaves the task's earlier run open, paused or not: two runs of one task are open.
 * - N20 the overtaken run's loss outranks its late real outcome.
 * - N21 a report that only guesses (unfinished_at_resume, worker_restart) ends an open run, changes
 *       an ended one, or opens one.
 *
 * conduit-test-hyx7k.16: the runner delivers each fact once, in order, so facts apply as they arrive.
 * Written before the code:
 * - P1  a fact that arrives after the run ended (description, paused total) is dropped, or changes
 *       the outcome.
 * - P2  a fact the provider says again is taken for the old one: A, B, A ends at B.
 * - P3  another runner's facts, or a retired one's, change a run beyond a real outcome.
 * - P5  a confirmation changes a Known list, counts from an earlier query, or leaves a check its old
 *       deadline.
 * - P6  a runner that never listed its tasks stays Unknown after a confirmation.
 * - P7  a serving runner's facts from before its query was replaced lose a run, its description or
 *       its overtaking; or its list from then settles the tasks, or arms an alarm before they settle.
 *
 * conduit-test-hyx7k.17: the daemon starts with a stored list. Written before the code:
 * - S1  an off-list alarm fires between the daemon's start and the runner's next list, at the start
 *       or after it, whether it came due while the daemon was down or not.
 * - S2  a second start before that list fires it, or writes again.
 * - S3  the reattach and its list do not settle the start: a named run stays checking, or an
 *       omitted one keeps a stale deadline instead of a fresh 60 s.
 * - S4  a start with no off-list alarm writes events, or moves another deadline.
 * - S5  a runner that never returns keeps its runs open after its process_lost.
 *
 * A list or confirmation can wait at the runner while the daemon is away. Written before the code:
 * - R1  its 60 s count from when the runner made it, so one that waited longer arms a deadline that
 *       has passed, and the scheduler ends a run the next waiting list still names.
 * - R2  a run such a list names, or ends, is dated by when the daemon received it.
 *
 * conduit-test-hyx7k.15: a run in the foreground ends with what waits for it. Written before the code:
 * - E1  a foreground run the main thread waits for stays open once the main thread is idle.
 * - E2  its outcome is wrong: a turn a Stop ended stops it, any other loses it, both "Run ended".
 * - E3  a background run, one nobody is known to wait for, or a foreground run under either, ends at
 *       the main thread's idle.
 * - E4  a Run or wake ending, however it ends and forced or not, changes a Task Run.
 * - E5  a foreground run outlives the run that waits for it, however deep, or starts under one that
 *       has ended and stays open.
 * - E6  a late real outcome does not replace lost "Run ended", or changes a run the Stop ended.
 * - E7  runs naming each other as parent never settle, or loop.
 * - E8  ending a paused run this way loses its paused time.
 * - E9  a subagent resumed by someone other than its first parent ends because that parent has ended.
 * - E10 a run whose idle was missed, or that starts after its turn's idle, outlives the next idle.
 * - E11 an idle that ends nothing writes events; one from another runner ends this one's runs.
 * - E12 an idle reported under a query replaced since ends nothing.
 *
 * conduit-test-hyx7k.12: Codex background commands are Task Runs too. The task id is the process id
 * and the run id the command's item id, which carries no order. Written before the code:
 * - C1  a process id used again under an item id sorting before the earlier one is taken as late: a
 *       start, list or end of it opens no run, or leaves the earlier run open.
 * - C2  a frame without a run id, or a parent task, names the run whose id sorts highest instead of
 *       the task's latest.
 * - C3  a list opens its runs in item id order, so the wrong one of two overtakes.
 * - C4  "a resumed task's run waits for its own end" asks the ids which run came first.
 * - C5  the working directory a start names is missing from the view, or lost to a later start, list
 *       or restart.
 * - C6  an end crossing the list that omits its command leaves the run checking, or lost over its
 *       real outcome, in either order.
 * - C7  Claude's runs stop being ordered by run id.
 *
 * conduit-test-hyx7k.14: the snapshot set goes. Of a list, the ledger keeps which runs it carries,
 * that one came, and the mark: whether it has an entry the ledger cannot name. Written before the code:
 * - M1  an entry the ledger cannot name opens a run or shows as a task, or shows no sign of itself, so
 *       the runner reads as having none and is retired.
 * - M2  an ambient one marks.
 * - M3  a marked list stops doing a list's work: a named run it omits never ends lost, or one it names
 *       stays checking, before or after a reconnect's confirmation.
 * - M4  the mark outlives a list without such an entry, its query or its process.
 * - M5  the mark is lost to a confirmation, a restart or a daemon start, or an earlier query's list
 *       sets it.
 * - M6  an older build's empty list leaves its tasks Unknown, so its idle runner is never retired.
 * - M7  the same marked list again writes events.
 * - M8  ending the session with only a mark or a paused run asks nobody, or a foreground run asks.
 * - M9  a confirm given before a run started, paused, resumed or ended, or before the mark came or
 *       went, still destroys.
 * - M10 lost work names a run lost off its list, one in the foreground, or one whose real outcome came;
 *       says nothing for a runner whose tasks were Unknown or marked; or says a label twice.
 * - M11 while marked, a person cannot stop a run they can see, or "all" stops only the named ones.
 * - M12 a stop an earlier build asked for, of a task no run was kept for, is taken as done while the
 *       runner's tasks are unknown, or never ends; or a held run's end leaves its stop acting.
 *
 * conduit-test-hyx7k.7: a stop resolves within 10 seconds. Written before the code:
 * - K1  a Stop leaves its run open, or something the provider says after it opens the run again.
 * - K2  a Stopping run reads checking, keeps its off-list alarm, or a list that omits it arms one.
 * - K3  its deadline never fires, fires early, waits for a list, or is lost to a restart; or one that
 *       passed while the daemon was down does not fire at the next start.
 * - K4  a run nobody stopped ends "stop unconfirmed", or a stopped one the deadline ends has another
 *       reason, or its task's rows are left running.
 * - K5  a Stopping run that something else ends (its process, its session, a later run of its task, the
 *       main thread's idle, its parent) reads lost.
 * - K6  a failed report after a Stop, before or after the deadline, reads failed or leaves it lost; a
 *       completed one does not read completed; or a report changes a run already stopped.
 * - K7  a named Stop misses a foreground run, reaches one nobody named, or a later run of its task;
 *       "all" reaches a foreground run.
 * - K8  a second Stop asks the provider again, moves the deadline, or reads as refused.
 * - K9  the end of a session leaves a run open or lost, or an earlier runner's end reaches a later one's.
 * - K10 a paused run cannot be stopped, or its paused time is lost or runs on.
 * - K11 a session with only a Stopping background run ends unasked, or a Stop makes a confirm stale.
 * Review round 1 (also written before the code):
 * - K12 a retired runner's late report of a run the ledger never saw reads as a task's latest run, so
 *       the current runner's Stop is never sent: said before the Stop, before it is sent, or after.
 * - K13 a Stop not yet sent when its runner was replaced goes to the runner that replaced it, which
 *       has another run under the same task id: a Stop goes to whichever runner serves the session.
 * - K14 an end_session that succeeds leaves open a run that opened before it was issued, just before
 *       included, or one an earlier build recorded with no issue order.
 * - K15 it ends a run that opened after it was issued, on the next query or on the old one; or nothing
 *       ends the old query's run after that.
 * conduit-test-hyx7k.8 (a provider process, or its runner, is gone and says whether Conduit asked).
 * Written before the code:
 * - Q1  a run open when its process ends stays open, or goes off list 60 s later; a foreground one
 *       reads "Run ended", or what waits beneath it stays open.
 * - Q2  a process that died on its own leaves a run stopped, one Conduit ended leaves one lost, or the
 *       reason is another cause's; a Stopping run reads lost.
 * - Q3  a real outcome that lands after a crash is dropped, or one after an asked end replaces stopped.
 * - Q4  the end told twice, or its runner's loss after it, ends a run again or changes its reason; or
 *       it ends the next query's runs.
 * - Q5  an end told after a reattach, when the ledger knows the runner by its newer query, ends nothing.
 * - Q6  the next query starts Unknown though the old one said it was over, so its tasks read checking
 *       and a confirm waits on them; or it starts Known when nothing said so.
 * - Q7  work lost with its query is told again when the next query begins or its runner goes, or is
 *       filed under another query; or work Conduit ended is told as lost.
 * - Q8  a retired runner's query end, or one of a runner never started, changes anything.
 * - Q9  a process_lost stored before it had a cause reads as asked.
 * - Q10 the end settles its turn, so the result that lands after it is lost.
 * - Q11 with no run open on its runner, the end's cause changes the state, at once or later on. A
 *       query Conduit never read opened no run, so its end may always say asked (8.3). Only the Run
 *       it leaves unread by the agent differs: T5.
 *
 * conduit-test-hyx7k.9: the Restart Note (F7). It is the runs lost to a death nobody asked for, until
 * the agent has been told. Written before the code:
 * - T1  a run lost to an unasked death is not in the note: a foreground one, a nested one, one off its
 *       list; or one lost, stopped or ended any other way is, or an ambient one, or a Stopping one.
 * - T2  a second death before the message starts a second note, or loses the first one's runs.
 * - T3  a run whose real outcome came before the message is still in the note, or the only one leaves
 *       an empty note; or its outcome coming takes its neighbours along.
 * - T4  the note is told twice: by the next Run too, once one that told it ended; or by a Run that
 *       does not start from a user's message.
 * - T5  the note is lost: its Run was refused or stopped before the agent had it, or its process died
 *       unasked in the middle of it; or a run lost while its Run was on its way counts as told.
 * - T6  the end of the session, or its delete, leaves a note.
 * - T7  whether a run was work is read later, when its server is gone and its class has changed.
 * - T8  a restart loses the note or which Run carries it.
 * - T9  a Run whose note never reached the agent does not say so, so its row stays in the transcript
 *       beside the next one's.
 * The generated traces and the F12 shuffle run for both providers.
 */
import fc from "fast-check";
import { assert, describe, expect, it } from "vitest";
import { decodeClaudeSDKMessage } from "../../../../src/lib/contracts/providers/claude-agent-sdk.js";
import { claudeTaskRunEvidence } from "../../../../src/lib/provider/claude/claude-event-translator.js";
import type { SDKMessage } from "../../../../src/lib/provider/claude/types.js";
import * as decider from "../../../../src/lib/provider/run-ledger/run-ledger-decider.js";
import type {
	LedgerCommand,
	SendToken,
	TaskKey,
	Unsolicited,
} from "../../../../src/lib/provider/run-ledger/run-ledger-model.js";
import { driver } from "./harness.js";
import {
	actionArb,
	answer,
	confirm,
	dispatch,
	end,
	endSession,
	evidenceOf,
	type Frame,
	id,
	idle,
	keyOf,
	list,
	listed,
	noted,
	offList,
	type Pair,
	pair,
	processLost,
	queryEnds,
	requestRun,
	runIds,
	runs,
	runTrace,
	sessionEnded,
	sessionOver,
	shown,
	snapshot,
	start,
	stop,
	stopTasks,
	stopWait,
	task,
	tasks,
	terminal,
	traceArb,
	update,
	wake,
	wakeEnds,
} from "./task-run-traces.js";

describe("[hyx7k.16] task facts apply in the order they arrive", () => {
	it("task_updated after the end changes description and paused total, and leaves the outcome", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		task(
			p,
			"r1:1",
			keyOf("a", "r1"),
			update({ description: "renamed", pausedMs: 7 }),
		);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "completed",
			description: "renamed",
			pausedMs: 7,
		});
	});

	it("description A, B, A from the provider ends at A", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", { description: "A" }));
		for (const description of ["B", "A"]) {
			task(p, "r1:1", keyOf("a", "r1"), update({ description }));
			expect(runs(p.view()).get("a/r1")?.description).toBe(description);
		}
	});

	it("a frame without a run id names its task's latest run, ended or not", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", keyOf("a"), end("completed"));
		task(p, "r1:1", keyOf("a"), update({ description: "renamed" }));
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			outcome: "completed",
			description: "renamed",
		});
	});

	it("another runner's report changes no fact of a run but a real outcome", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", { backgrounded: false }));
		p.started("r2:1");
		const before = p.view().taskRuns;
		task(p, "r2:1", ...start("a", "r1", { description: "other" }));
		task(p, "r2:1", keyOf("a", "r1"), update({ description: "other" }));
		task(p, "r2:1", keyOf("a"), end("failed"));
		list(p, "r2:1", [keyOf("a", "r1")]);
		expect(p.view().taskRuns).toEqual(before);
		task(p, "r2:1", keyOf("a", "r1"), {
			...end("completed"),
			description: "other",
			pausedMs: 7,
		});
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			outcome: "completed",
			description: "a r1",
			pausedMs: 0,
		});
	});

	it("a confirmation ends Unknown, and restarts the 60 s of a checking run", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		p.advance(offList - 1);
		p.restart();
		p.started("r1:1", true);
		expect(p.view().tasks.tag).toBe("unknown");
		confirm(p, "r1:1");
		expect(shown(p.view())).toEqual(["a/r1"]);
		expect(p.alarmAt).toBe(p.now + offList);
		// Delivered again behind a lost ack, by which time the tasks are Known.
		p.advance(1_000);
		confirm(p, "r1:1");
		expect(p.events).toBe(0);
		p.advance(offList - 1_000);
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
	});

	it("P7: facts undelivered when their query was replaced apply, and leave the tasks Unknown", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		p.started("r1:2", true);
		task(p, "r1:1", ...start("a", "r2"));
		task(p, "r1:1", keyOf("a", "r2"), update({ description: "renamed" }));
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
		expect(runs(p.view()).get("a/r2")?.description).toBe("renamed");
		list(p, "r1:1", [keyOf("b", "r1")]);
		expect(runs(p.view()).get("a/r2")?.checking).toBe(true);
		expect(p.view().tasks.tag).toBe("unknown");
		expect(p.alarmAt).toBeUndefined();
		list(p, "r1:1", [keyOf("b", "r1")]);
		expect(p.events).toBe(0);
		confirm(p, "r1:2");
		expect(shown(p.view()).sort()).toEqual(["a/r2", "b/r1"]);
		expect(p.alarmAt).toBe(p.now + offList);
		// The runner delivers in order, so nothing earlier follows what settled them.
		list(p, "r1:1", []);
		expect(p.events).toBe(0);
	});

	it("a confirmation from an earlier query changes nothing", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		p.started("r1:2", true);
		confirm(p, "r1:1");
		expect(p.events).toBe(0);
		expect(p.view().tasks.tag).toBe("unknown");
		expect(p.alarmAt).toBeUndefined();
	});

	it.each([
		"claude",
		"codex",
	] as const)("a %s runner that never listed a task, or listed one before the restart, is Known once it confirms", (provider) => {
		const p = pair(provider);
		p.daemonStart(1_000);
		p.started("r1:1", true);
		expect(p.view().tasks.tag).toBe("unknown");
		confirm(p, "r1:1");
		expect(shown(p.view())).toEqual([]);
		list(p, "r1:1", [keyOf("p", "r1")]);
		p.daemonStart(1_000);
		p.started("r1:1", true);
		expect(p.view().tasks.tag).toBe("unknown");
		confirm(p, "r1:1");
		expect(shown(p.view())).toEqual(["p/r1"]);
	});
});

describe("[hyx7k.4] Task Runs: the ledger's own cases", () => {
	it("N1, N2: a start without run_id or below the task's latest run opens nothing", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", undefined));
		expect(p.view().taskRuns).toBeUndefined();
		expect(p.events).toBe(0);
		task(p, "r1:1", ...start("a", "r2"));
		task(p, "r1:1", ...start("a", "r1"));
		expect([...runs(p.view()).keys()]).toEqual(["a/r2"]);
	});

	it.each([
		{ by: "its start", paused: false },
		{ by: "its start", paused: true },
		{ by: "a list", paused: false },
		{ by: "a list", paused: true },
	])("N19, N20: a resumed run opened by $by ends the earlier one lost, off list, with paused $paused; its late real outcome replaces that", ({
		by,
		paused,
	}) => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", { toolCallId: "agent-call" }));
		if (paused) task(p, "r1:1", keyOf("a", "r1"), update({ paused }));
		p.advance(1_000);
		if (by === "a list") list(p, "r1:1", [keyOf("a", "r2")]);
		task(p, "r1:1", ...start("a", "r2", { toolCallId: "send-call" }));
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "lost",
			reason: "off list",
			toolCallId: "agent-call",
			paused: false,
			...(paused ? { pausedMs: 1_000 } : {}),
		});
		expect(runs(p.view()).get("a/r2")).toMatchObject({
			state: "open",
			toolCallId: "send-call",
			checking: false,
		});
		expect(p.alarmAt).toBeUndefined();
		task(p, "r1:1", keyOf("a", "r1"), end("stopped"));
		expect(runs(p.view()).get("a/r1")).toMatchObject({ outcome: "stopped" });
		expect(runs(p.view()).get("a/r1")?.reason).toBeUndefined();
		expect(runs(p.view()).get("a/r2")?.state).toBe("open");
	});

	it.each([
		"unfinished_at_resume",
		"worker_restart",
	] as const)("N21: a report with reason %s changes no run, open or ended, and opens none", (reason) => {
		const guess = (runId: string) =>
			claudeTaskRunEvidence(
				decodeClaudeSDKMessage({
					type: "system",
					subtype: "task_notification",
					task_id: "a",
					run_id: runId,
					status: "stopped",
					reason,
					summary: "a guess",
					output_file: "",
					uuid: "00000000-0000-4000-8000-000000000001",
					session_id: "s",
				}) as SDKMessage,
			);
		expect(guess("r1")).toBeUndefined();
	});

	it("[hyx7k.15] a failure only a notification reports keeps the provider's explanation", () => {
		const ended = (status: string, summary: string) =>
			claudeTaskRunEvidence(
				decodeClaudeSDKMessage({
					type: "system",
					subtype: "task_notification",
					task_id: "a",
					run_id: "r1",
					status,
					summary,
					output_file: "",
					uuid: "00000000-0000-4000-8000-000000000001",
					session_id: "s",
				}) as SDKMessage,
			)?.event;
		expect(ended("failed", "ran out of turns")).toEqual({
			tag: "ended",
			outcome: "failed",
			error: "ran out of turns",
		});
		expect(ended("failed", "")).toEqual({ tag: "ended", outcome: "failed" });
		expect(ended("completed", "all done")).toEqual({
			tag: "ended",
			outcome: "completed",
		});
	});

	it("N3: a frame without run_id applies to its task's latest run, or to nothing", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("a", "r2"));
		task(p, "r1:1", keyOf("a"), { tag: "updated", description: "renamed" });
		expect(runs(p.view()).get("a/r1")?.description).toBe("a r1");
		expect(runs(p.view()).get("a/r2")?.description).toBe("renamed");
		task(p, "r1:1", keyOf("a"), { tag: "ended", outcome: "completed" });
		expect(runs(p.view()).get("a/r2")?.outcome).toBe("completed");
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("lost");
		// The latest run keeps its first outcome, and a second bare end never reaches r1 (F4).
		task(p, "r1:1", keyOf("a"), { tag: "ended", outcome: "failed" });
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("lost");
		expect(p.events).toBe(0);
	});

	it("N4, F13: updated only changes a held run, and the run keeps the provider's description", () => {
		const p = pair();
		task(p, "r1:1", keyOf("a", "r1"), { tag: "updated", description: "x" });
		expect(p.view().taskRuns).toBeUndefined();
		task(
			p,
			"r1:1",
			...start("a", "r1", { description: "provider's", backgrounded: false }),
		);
		task(p, "r1:1", keyOf("a", "r1"), {
			tag: "updated",
			description: "provider's later",
			backgrounded: true,
		});
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			description: "provider's later",
			backgrounded: true,
		});
	});

	it("F14: a nested run names its parent task's latest run", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("a", "r2"));
		task(p, "r1:1", ...start("b", "r1", { parentTaskId: "a" }));
		expect(runs(p.view()).get("b/r1")?.parent).toEqual(keyOf("a", "r2"));
	});

	it("off list: checking, then lost after 60 s with no lost work; a later real outcome replaces lost, nothing replaces it (F3, F7, N9)", () => {
		const p = pair();
		list(p, "r1:1", []);
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [keyOf("a", "r1")]);
		expect(runs(p.view()).get("a/r1")?.checking).toBe(false);
		list(p, "r1:1", []);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "open",
			checking: true,
		});
		expect(p.alarmAt).toBe(p.now + offList);
		const lostBefore = p.view().lostWork;
		expect(p.advance(offList - 1).tag).toBe("Accepted");
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		const fired = p.advance(1);
		assert(fired.tag === "Accepted");
		expect(fired.delisted).toEqual(["a"]);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "lost",
			reason: "off list",
		});
		expect(p.view().lostWork).toEqual(lostBefore);
		task(p, "r1:1", keyOf("a", "r1"), { tag: "ended", outcome: "completed" });
		expect(runs(p.view()).get("a/r1")).toMatchObject({ outcome: "completed" });
		expect(runs(p.view()).get("a/r1")?.reason).toBeUndefined();
		task(p, "r1:1", keyOf("a", "r1"), { tag: "ended", outcome: "failed" });
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("completed");
		expect(p.events).toBe(0);
	});

	it("N6: a list naming a checking run clears it, and its alarm with it", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		expect(p.alarmAt).toBeDefined();
		list(p, "r1:1", [keyOf("a", "r1")]);
		expect(runs(p.view()).get("a/r1")?.checking).toBe(false);
		expect(p.alarmAt).toBeUndefined();
	});

	it("N5: a paused run gets no alarm, and once it resumes only a list that omits it starts one", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		task(p, "r1:1", keyOf("a", "r1"), { tag: "updated", paused: true });
		expect(runs(p.view()).get("a/r1")?.paused).toBe(true);
		expect(p.alarmAt).toBeUndefined();
		p.advance(offList * 2);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		task(p, "r1:1", keyOf("a", "r1"), { tag: "updated", paused: false });
		expect(p.alarmAt).toBeUndefined();
		p.advance(1);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		list(p, "r1:1", []);
		expect(p.alarmAt).toBe(p.now + offList);
	});

	it("F9, N10: while the list is Unknown runs keep their state and the alarm waits; the next Known list starts a fresh 60 s", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		p.observe("r1:2", { kind: "activity" });
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "open",
			checking: true,
		});
		expect(p.alarmAt).toBeUndefined();
		p.advance(offList * 2);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		list(p, "r1:2", []);
		expect(p.alarmAt).toBe(p.now + offList);
		p.advance(offList);
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
	});

	it("N7: retiring a runner ends its open runs lost, process ended", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1", { backgrounded: false }));
		p.started("r2:1");
		for (const run of p.view().taskRuns ?? [])
			expect(run).toMatchObject({
				state: "ended",
				outcome: "lost",
				reason: "process ended",
			});
		// A retired runner's start opens nothing; its real outcome still replaces lost.
		task(p, "r1:1", ...start("c", "r1"));
		expect(runs(p.view()).has("c/r1")).toBe(false);
		task(p, "r1:1", keyOf("a", "r1"), { tag: "ended", outcome: "completed" });
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("completed");
	});

	it("S1-S3: an alarm due at the daemon's start waits for the runner's next list, over a second start too", () => {
		for (const named of [true, false]) {
			const p = pair();
			task(p, "r1:1", ...start("a", "r1"));
			list(p, "r1:1", []);
			expect(p.daemonStart(offList * 2)).toBeGreaterThan(0);
			expect(runs(p.view()).get("a/r1")).toMatchObject({
				state: "open",
				checking: true,
			});
			expect(p.alarmAt).toBeUndefined();
			expect(p.daemonStart(offList * 2)).toBe(0);
			p.started("r1:1", true);
			p.advance(offList * 2);
			expect(runs(p.view()).get("a/r1")?.state).toBe("open");
			list(p, "r1:1", named ? [keyOf("a", "r1")] : []);
			expect(p.alarmAt).toBe(named ? undefined : p.now + offList);
			p.advance(offList - 1);
			expect(runs(p.view()).get("a/r1")?.state).toBe("open");
			p.advance(1);
			expect(runs(p.view()).get("a/r1")?.reason).toBe(
				named ? undefined : "off list",
			);
		}
	});

	it("S4, S5: a start writes nothing without an off-list alarm, and a runner that never returns ends its runs", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [keyOf("a", "r1")]);
		expect(p.daemonStart(offList * 2)).toBe(0);
		list(p, "r1:1", []);
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: true }));
		expect(p.daemonStart(offList * 2)).toBe(0);
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: false }));
		list(p, "r1:1", []);
		p.daemonStart(offList * 2);
		p.step({
			verb: "settle",
			settlement: { kind: "process_lost", runnerId: "r1", retiredAt: p.now },
		});
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "lost",
			reason: "process ended",
		});
	});

	it("D: a same-label reattach after a restart waits for a list or a confirmation before any off-list alarm", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		expect(p.alarmAt).toBe(p.now + offList);
		p.restart();
		p.started("r1:1", true);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "open",
			checking: true,
		});
		expect(p.alarmAt).toBeUndefined();
		p.advance(offList * 2);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		list(p, "r1:1", [keyOf("a", "r1")]);
		expect(runs(p.view()).get("a/r1")?.checking).toBe(false);
		expect(p.alarmAt).toBeUndefined();
	});

	it.each([
		"list",
		"confirmation",
	])("R1: a %s that waited while the daemon was away starts the 60 s when it is received", (what) => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", []);
		p.restart();
		p.started("r1:1", true);
		const received = { receivedAt: p.now + offList * 3 };
		if (what === "list") list(p, "r1:1", [], received);
		else confirm(p, "r1:1", received);
		expect(p.alarmAt).toBe(received.receivedAt + offList);
		p.advance(offList * 4 - 1);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "open",
			checking: true,
		});
		p.advance(1);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			outcome: "lost",
			reason: "off list",
		});
	});

	it("R1: a run first missing from a list that waited has its 60 s from when it is received", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		const receivedAt = p.now + offList * 3;
		list(p, "r1:1", [], { receivedAt });
		expect(p.alarmAt).toBe(receivedAt + offList);
		list(p, "r1:1", [keyOf("a", "r1")], { receivedAt });
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "open",
			checking: false,
		});
		expect(p.alarmAt).toBeUndefined();
	});

	it("R2: a run opened by a list that waited keeps the runner's time", () => {
		const p = pair();
		list(p, "r1:1", [keyOf("a", "r1")], { receivedAt: p.now + offList });
		expect(runs(p.view()).get("a/r1")?.openedAt).toBe(p.now);
	});

	it("A: a runless list entry is its task's open run", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [keyOf("a")]);
		expect(shown(p.view())).toEqual(["a/r1"]);
		expect(runs(p.view()).get("a/r1")?.checking).toBe(false);
		expect(p.alarmAt).toBeUndefined();
		list(p, "r1:1", [keyOf("a")]);
		expect(p.events).toBe(0);
		// A later run's end, whose start the ledger never saw, overtakes r1 too: a bare entry then
		// names no open run.
		task(p, "r1:1", keyOf("a", "r3"), { tag: "ended", outcome: "completed" });
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
		list(p, "r1:1", [keyOf("a")]);
		expect(p.view().tasks).toMatchObject({ tag: "unknown", tasks: [] });
	});

	it("LI7: a later run's end from a retired runner is recorded and leaves the open run be", () => {
		const p = pair();
		p.started("r2:1");
		list(p, "r2:1", [keyOf("a", "r1")]);
		task(p, "r1:1", keyOf("a", "r2"), end("completed"));
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		expect(runs(p.view()).get("a/r2")?.outcome).toBe("completed");
		expect(shown(p.view())).toEqual(["a/r1"]);
	});

	it("B: a list and a start for one run merge, the last to say a fact winning", () => {
		const entry = {
			key: keyOf("a", "r1"),
			taskType: "local_agent",
			description: "listed",
			ambient: true,
		};
		for (const listFirst of [true, false]) {
			const p = pair();
			task(p, "r1:1", ...start("b", "r1"));
			if (listFirst) snapshot(p, "r1:1", [entry]);
			task(p, "r1:1", ...start("a", "r1", { parentTaskId: "b" }));
			if (!listFirst) snapshot(p, "r1:1", [entry]);
			expect(runs(p.view()).get("a/r1")).toMatchObject({
				state: "open",
				description: listFirst ? "a r1" : "listed",
				ambient: !listFirst,
				toolCallId: "call-a-r1",
				parent: keyOf("b", "r1"),
				checking: false,
			});
			snapshot(p, "r1:1", [{ ...entry, ambient: false }]);
			expect(runs(p.view()).get("a/r1")).toMatchObject({
				description: "listed",
				ambient: false,
			});
			snapshot(p, "r1:1", [{ ...entry, ambient: false }]);
			expect(p.events).toBe(0);
		}
	});

	it("C: repeated ends write nothing, and a bare end with no run writes nothing", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1"));
		const done = end("completed");
		task(p, "r1:1", keyOf("a", "r1"), done);
		task(p, "r1:1", keyOf("b", "r1"), done);
		task(p, "r1:1", keyOf("a", "r1"), done);
		expect(p.events).toBe(0);
		task(p, "r1:1", keyOf("b", "r1"), done);
		expect(p.events).toBe(0);
		task(p, "r1:1", keyOf("c"), done);
		expect(p.events).toBe(0);
	});

	it("the pause clock: the ledger sums paused time, folds an open pause into the end, and takes the provider's total", () => {
		const p = pair();
		const paused = (taskId: string, value: boolean, pausedMs?: number) =>
			task(p, "r1:1", keyOf(taskId, "r1"), {
				tag: "updated",
				paused: value,
				...(pausedMs === undefined ? {} : { pausedMs }),
			});
		task(p, "r1:1", ...start("a", "r1"));
		paused("a", true);
		p.advance(5_000);
		paused("a", false);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			paused: false,
			pausedMs: 5_000,
		});
		paused("a", true);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			paused: true,
			pausedMs: 5_000,
			pausedAt: p.now,
		});
		p.advance(2_000);
		task(p, "r1:1", keyOf("a", "r1"), { tag: "ended", outcome: "completed" });
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			paused: false,
			pausedMs: 7_000,
		});
		expect(runs(p.view()).get("a/r1")?.pausedAt).toBeUndefined();
		task(p, "r1:1", ...start("b", "r1"));
		paused("b", true);
		p.advance(1_000);
		paused("b", false, 4_200);
		expect(runs(p.view()).get("b/r1")?.pausedMs).toBe(4_200);
	});

	it("N18: a terminal task_updated keeps the provider's paused total and description through the translator", () => {
		const p = pair();
		const frame = (patch: Record<string, unknown>) => {
			const evidence = claudeTaskRunEvidence(
				decodeClaudeSDKMessage({
					type: "system",
					subtype: "task_updated",
					task_id: "a",
					run_id: "r1",
					patch,
					uuid: "00000000-0000-4000-8000-000000000001",
					session_id: "s",
				}) as SDKMessage,
			);
			assert(evidence !== undefined, "the frame is a run fact");
			task(p, "r1:1", evidence.key, evidence.event);
		};
		task(p, "r1:1", ...start("a", "r1"));
		frame({ status: "paused" });
		p.advance(5_000);
		frame({
			status: "completed",
			total_paused_ms: 9_000,
			description: "a, finished",
		});
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "completed",
			paused: false,
			pausedMs: 9_000,
			description: "a, finished",
		});
	});
});

const lostWithRun = { state: "ended", outcome: "lost", reason: "Run ended" };
const foreground = { backgrounded: false };
/** Launched by the main thread's own tool call, which waits for it. */
const byMain = { ...foreground, awaitedBy: "main" } as const;
/** Launched by another run, which waits for it. */
const under = (parentTaskId: string) =>
	({ ...foreground, awaitedBy: "parent", parentTaskId }) as const;

describe("[hyx7k.14] a list entry the ledger cannot name marks its runner", () => {
	const plain = keyOf("p");
	const lose = (p: Pair, runnerId = "r1") =>
		p.step({
			verb: "settle",
			settlement: { kind: "process_lost", runnerId, retiredAt: p.now },
		});
	let ends = 0;
	/** Ends the session; the entry a person is asked to confirm, or undefined when it needs none. */
	const endSession = (p: Pair) => {
		p.step({
			verb: "control",
			control: { kind: "end", commandId: `end-${++ends}`, deadlineAt: null },
		});
		return p.view().pendingConfirm?.snapshotEntry;
	};
	const answerConfirm = (p: Pair, snapshotEntry: number | undefined) => {
		assert(snapshotEntry !== undefined, "a confirm is asked for");
		return p.step({
			verb: "control",
			control: { kind: "confirm_escalation", snapshotEntry },
		});
	};
	const marked = { tag: "unknown", label: "r1:1", tasks: [] } as const;

	it("M1, M6, M7: it opens no run and reads unknown until a list without one; an empty list ends Unknown", () => {
		const p = pair();
		list(p, "r1:1", [plain]);
		expect(p.view()).toMatchObject({ tasks: marked, anythingMayAct: true });
		expect(p.view().taskRuns ?? []).toEqual([]);
		list(p, "r1:1", [plain]);
		expect(p.events).toBe(0);
		list(p, "r1:1", []);
		expect(p.view()).toMatchObject({
			tasks: { tag: "none" },
			anythingMayAct: false,
		});
		p.daemonStart(1_000);
		p.started("r1:1", true);
		expect(p.view().tasks).toEqual({ tag: "unknown", label: "r1:1" });
		list(p, "r1:1", []);
		expect(p.view().tasks).toEqual({ tag: "none" });
	});

	it("M2: an ambient one marks nothing", () => {
		const p = pair();
		snapshot(p, "r1:1", [
			{ key: plain, taskType: "monitor", description: "w", ambient: true },
		]);
		expect(p.view()).toMatchObject({
			tasks: { tag: "none" },
			anythingMayAct: false,
		});
	});

	it.each([
		"none",
		"a restart",
		"a reconnect's confirmation",
	])("M3, M5: a run its list omits ends lost after 60 s and the runner stays marked, with %s between", (between) => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1"));
		list(p, "r1:1", [plain, keyOf("b", "r1")]);
		if (between === "a restart") p.restart();
		if (between === "a reconnect's confirmation") {
			p.advance(offList - 1);
			p.daemonStart(offList);
			p.started("r1:1", true);
			expect(p.view().tasks).toEqual({ tag: "unknown", label: "r1:1" });
			p.advance(offList);
			expect(runs(p.view()).get("a/r1")?.state).toBe("open");
			confirm(p, "r1:1");
		}
		expect(runs(p.view()).get("a/r1")?.checking).toBe(true);
		expect(runs(p.view()).get("b/r1")?.checking).toBe(false);
		p.advance(offList - 1);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		p.advance(1);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			outcome: "lost",
			reason: "off list",
		});
		task(p, "r1:1", keyOf("b", "r1"), end("completed"));
		expect(p.view()).toMatchObject({ tasks: marked, anythingMayAct: true });
	});

	it("M4, M5: the mark goes with its query or its process, and only the current query's list sets it", () => {
		const p = pair();
		list(p, "r1:1", [plain]);
		p.observe("r1:2", { kind: "activity" });
		list(p, "r1:1", [plain]);
		expect(p.events).toBe(0);
		confirm(p, "r1:2");
		expect(p.view().tasks).toEqual({ tag: "none" });
		list(p, "r1:2", [plain]);
		expect(p.view().tasks).toMatchObject({ tag: "unknown", tasks: [] });
		lose(p);
		expect(p.view().tasks).toEqual({ tag: "none" });
		p.started("r2:1");
		expect(p.view().tasks).toEqual({ tag: "none" });
	});

	it("M8, M9: ending the session asks for a mark alone, and again once the mark has gone and come back", () => {
		const p = pair();
		list(p, "r1:1", [plain]);
		const asked = endSession(p);
		expect(p.view().pendingConfirm).toMatchObject({
			step: "end_session",
			tasks: marked,
		});
		task(p, "r1:1", ...start("a", "r1"));
		expect(answerConfirm(p, asked)).toMatchObject({ tag: "Rejected" });
		list(p, "r1:1", [keyOf("a", "r1")]);
		const named = p.view().pendingConfirm?.snapshotEntry;
		expect(p.view().pendingConfirm?.tasks.tag).toBe("live");
		list(p, "r1:1", [plain, keyOf("a", "r1")]);
		expect(answerConfirm(p, named)).toMatchObject({ tag: "Rejected" });
		expect(answerConfirm(p, p.view().pendingConfirm?.snapshotEntry).tag).toBe(
			"Accepted",
		);
	});

	it("M8: ending the session does not ask for a foreground run", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", { backgrounded: false }));
		expect(endSession(p)).toBeUndefined();
	});

	it("M8, M9: ending the session asks for a paused run, and a confirm from before it paused, resumed or ended asks again", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1"));
		let asked = endSession(p);
		for (const event of [
			update({ paused: true }),
			update({ paused: false }),
			end("completed"),
		]) {
			task(p, "r1:1", keyOf("a", "r1"), event);
			expect(answerConfirm(p, asked)).toMatchObject({ tag: "Rejected" });
			asked = p.view().pendingConfirm?.snapshotEntry;
		}
		task(p, "r1:1", keyOf("b", "r1"), update({ paused: true }));
		expect(p.view().pendingConfirm?.tasks).toMatchObject({
			tag: "live",
			tasks: [{ key: keyOf("b", "r1") }],
		});
	});

	it("M10: lost work names the background runs that ended with their process, and only those", () => {
		const p = pair();
		task(p, "r1:1", ...start("off", "r1"));
		list(p, "r1:1", []);
		p.advance(offList);
		task(p, "r1:1", ...start("fg", "r1", { backgrounded: false }));
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1"));
		list(p, "r1:1", [keyOf("a", "r1"), keyOf("b", "r1")]);
		expect(p.view().lostWork).toEqual([]);
		lose(p);
		lose(p);
		expect(p.view().lostWork).toMatchObject([
			{ tag: "known", label: "r1:1", tasks: [{ key: keyOf("a", "r1") }, {}] },
		]);
		p.restart();
		// Its real outcome still came: it was not lost.
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		expect(p.view().lostWork).toMatchObject([
			{ tag: "known", tasks: [{ key: keyOf("b", "r1") }] },
		]);
	});

	it.each([
		"marked",
		"Unknown",
	])("M10: a runner whose tasks were %s says once that work may be lost, whatever runs it named", (how) => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [keyOf("a", "r1"), ...(how === "marked" ? [plain] : [])]);
		if (how === "Unknown") p.started("r1:1", true);
		lose(p);
		lose(p);
		expect(p.view().lostWork).toEqual([{ tag: "unknown", label: "r1:1" }]);
	});

	it("M11: while marked, a run a person names stops, and all tasks do not", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		list(p, "r1:1", [plain, keyOf("a", "r1")]);
		expect(stopTasks(p, "all").tag).toBe("Rejected");
		expect(stopTasks(p, [plain]).tag).toBe("Rejected");
		const stopped = stopTasks(p, [keyOf("a", "r1")]);
		assert(stopped.tag === "Accepted");
		expect(stopped.effects).toMatchObject([
			{ effect: { kind: "stop_task", key: keyOf("a", "r1") } },
		]);
	});

	it.each([
		{ held: false, unknown: "Unknown" },
		{ held: false, unknown: "marked" },
		{ held: true, unknown: "Unknown" },
	])("M12: a stop of a task (its run held: $held) may act while tasks are $unknown until it is known to be over", ({
		held,
		unknown,
	}) => {
		let state = decider.initialSessionLedgerState("s1", "claude");
		let sequence = 0;
		const step = (command: LedgerCommand) => {
			const decision = decider.decide(state, command, {
				now: 100,
				sequence: ++sequence,
				newId: () => `id-${sequence}`,
				policy: { settleMs: 7_000, probeMs: 10, nativeCommandMs: 30 },
			});
			assert(decision.tag === "Accepted");
			state = decision.events.reduce(decider.evolve, state);
		};
		const observe = (evidence: Unsolicited) =>
			step({
				verb: "observe",
				observation: {
					tag: "Unsolicited",
					label: "r1:1",
					eventId: `e${sequence}`,
					...evidence,
				},
			});
		const reattach = (reattached: boolean) =>
			step({
				verb: "settle",
				settlement: { kind: "process_started", label: "r1:1", reattached },
			});
		const key = keyOf("a", "r1");
		reattach(false);
		observe({ kind: "task_event", key, event: start("a", "r1")[1] });
		observe({ kind: "tasks_snapshot", tasks: listed([key]) });
		step({
			verb: "control",
			control: { kind: "stop_tasks", tasks: [key], deadlineAt: 10_100 },
		});
		// The records of a build that kept no Task Runs hold the stop alone.
		if (!held) {
			const empty = decider.initialSessionLedgerState("s1", "claude");
			const kept = decider
				.eventChanges(decider.correctionTo(empty, state))
				.filter(({ kind }) => kind !== "taskRun");
			state = decider.evolve(empty, decider.recordsEvent(kept));
		}
		const stops = () =>
			decider
				.viewLedger(state)
				.live.filter(({ effect }) => effect.kind === "stop_task").length;
		if (unknown === "Unknown") reattach(true);
		else observe({ kind: "tasks_snapshot", tasks: listed([keyOf("a")]) });
		expect(stops()).toBe(1);
		if (held) observe({ kind: "task_event", key, event: end("stopped") });
		else observe({ kind: "tasks_snapshot", tasks: [] });
		expect(stops()).toBe(0);
	});
});

describe("[hyx7k.15] a foreground run ends with what waits for it", () => {
	it.each([
		{ interrupted: false, outcome: "lost" },
		{ interrupted: true, outcome: "stopped" },
	])("E1, E2, E3: the main thread's idle (interrupted: $interrupted) ends what it waits for $outcome, and nothing else", ({
		interrupted,
		outcome,
	}) => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", byMain));
		task(p, "r1:1", ...start("b", "r1", under("a")));
		// Moved to the background while the main thread waited.
		task(p, "r1:1", ...start("c", "r1", byMain));
		task(p, "r1:1", keyOf("c", "r1"), update({ backgrounded: true }));
		task(p, "r1:1", ...start("d", "r1", under("c")));
		// A workflow, and its agent's shell: no start says anybody waits.
		task(p, "r1:1", ...start("w", "r1", foreground));
		task(p, "r1:1", ...start("s", "r1", { ...foreground, parentTaskId: "w" }));
		idle(p, interrupted);
		for (const key of ["a/r1", "b/r1"])
			expect(runs(p.view()).get(key)).toMatchObject({
				state: "ended",
				outcome,
				reason: "Run ended",
			});
		for (const key of ["c/r1", "d/r1", "w/r1", "s/r1"])
			expect(runs(p.view()).get(key)?.state).toBe("open");
		// It never rejoins or leaves the list a Stop tasks acts on, so no confirm goes stale.
		expect(p.alarmAt).toBeUndefined();
	});

	it("E3: an unflagged workflow is on no list until one names it, so a list without it starts no alarm", () => {
		const p = pair();
		task(p, "r1:1", ...start("w", "r1", foreground));
		list(p, "r1:1", []);
		expect(p.alarmAt).toBeUndefined();
		list(p, "r1:1", [keyOf("w", "r1")]);
		list(p, "r1:1", []);
		expect(p.alarmAt).toBeDefined();
	});

	it.each([
		{ how: end("completed"), outcome: "lost" },
		{ how: end("failed"), outcome: "lost" },
		{ how: end("stopped"), outcome: "stopped" },
	] as const)("E3, E5: a foreground agent nested in a background one runs on past the idle, and ends $outcome when its parent ends $how.outcome", ({
		how,
		outcome,
	}) => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1", under("a")));
		task(p, "r1:1", ...start("c", "r1", under("b")));
		task(p, "r1:1", ...start("d", "r1", { parentTaskId: "a" }));
		idle(p);
		for (const run of p.view().taskRuns ?? []) expect(run.state).toBe("open");
		task(p, "r1:1", keyOf("a", "r1"), how);
		for (const key of ["b/r1", "c/r1"])
			expect(runs(p.view()).get(key)).toMatchObject({
				state: "ended",
				outcome,
				reason: "Run ended",
			});
		// It was in the background itself.
		expect(runs(p.view()).get("d/r1")?.state).toBe("open");
	});

	it("E5: a foreground run ends with a parent lost off its list, and one that starts after its parent ended ends at once", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1", under("a")));
		list(p, "r1:1", []);
		p.advance(offList);
		expect(runs(p.view()).get("a/r1")?.reason).toBe("off list");
		expect(runs(p.view()).get("b/r1")).toMatchObject(lostWithRun);
		const late = start("c", "r1", under("a"));
		task(p, "r1:1", ...late);
		expect(runs(p.view()).get("c/r1")).toMatchObject(lostWithRun);
		task(p, "r1:1", ...late);
		expect(p.events).toBe(0);
		task(p, "r1:1", ...start("d", "r1", { parentTaskId: "a" }));
		expect(runs(p.view()).get("d/r1")?.state).toBe("open");
	});

	it("E4: no end of a Run or wake changes a Task Run, forced or not", () => {
		for (const how of ["completed", "error", "interrupted"] as const) {
			const p = pair();
			task(p, "r1:1", ...start("a", "r1", byMain));
			const before = p.view().taskRuns;
			const runId = requestRun(p, "A");
			dispatch(p, runId);
			terminal(p, runId, how);
			wake(p);
			wakeEnds(p, how);
			wake(p);
			stop(p, "stop", p.now + 5_000);
			p.advance(5_000);
			expect(p.view().active).toBeUndefined();
			expect(p.view().taskRuns).toEqual(before);
		}
	});

	it("E9: a foreground subagent the main thread resumed runs on though its first parent has ended, until the idle", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1", under("a")));
		task(p, "r1:1", keyOf("b", "r1"), end("completed"));
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		task(p, "r1:1", ...start("b", "r2", { ...byMain, parentTaskId: "a" }));
		expect(runs(p.view()).get("b/r2")?.state).toBe("open");
		idle(p);
		expect(runs(p.view()).get("b/r2")).toMatchObject(lostWithRun);
	});

	it("E9: a foreground subagent another agent resumed runs on when its first parent ends, until its own end", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1"));
		task(p, "r1:1", ...start("b", "r1", under("a")));
		task(p, "r1:1", keyOf("b", "r1"), end("completed"));
		// It still names its first parent, not the agent that resumed it.
		task(p, "r1:1", ...start("b", "r2", under("a")));
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		idle(p);
		expect(runs(p.view()).get("b/r2")?.state).toBe("open");
		task(p, "r1:1", keyOf("b", "r2"), end("completed"));
		expect(runs(p.view()).get("b/r2")?.outcome).toBe("completed");
	});

	it("E10: the next idle ends a run whose own turn's idle never came, or came before its start", () => {
		const p = pair();
		wake(p);
		task(p, "r1:1", ...start("a", "r1", byMain));
		wakeEnds(p);
		wake(p);
		wakeEnds(p);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		idle(p);
		expect(runs(p.view()).get("a/r1")).toMatchObject(lostWithRun);
		task(p, "r1:1", ...start("b", "r1", byMain));
		expect(runs(p.view()).get("b/r1")?.state).toBe("open");
		idle(p);
		expect(runs(p.view()).get("b/r1")).toMatchObject(lostWithRun);
	});

	it("E10: a run whose first start did not say who waits ends at the idle after a start that does", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", foreground));
		idle(p);
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		task(p, "r1:1", ...start("a", "r1", byMain));
		idle(p);
		expect(runs(p.view()).get("a/r1")).toMatchObject(lostWithRun);
	});

	it("E11: an idle with nothing to end is decided and writes nothing, and one runner's ends no other's runs", () => {
		const p = pair();
		expect(idle(p)).toMatchObject({ tag: "Accepted" });
		expect(p.events).toBe(0);
		task(p, "r1:1", ...start("a", "r1", byMain));
		idle(p, false, "r2:1");
		expect(runs(p.view()).get("a/r1")?.state).toBe("open");
		// Codex starts only background runs, but its runner may say so too.
		expect(idle(pair("codex"))).toMatchObject({ tag: "Accepted" });
	});

	it("E12: an idle the runner sent before its query was replaced still ends that query's runs", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", byMain));
		p.started("r1:2", true);
		idle(p, true);
		expect(runs(p.view()).get("a/r1")?.outcome).toBe("stopped");
	});

	it("E6: a late real outcome replaces lost, Run ended, and changes nothing a Stop ended", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", byMain));
		idle(p);
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		expect(runs(p.view()).get("a/r1")).toMatchObject({ outcome: "completed" });
		expect(runs(p.view()).get("a/r1")?.reason).toBeUndefined();
		task(p, "r1:1", ...start("b", "r1", byMain));
		idle(p, true);
		task(p, "r1:1", keyOf("b", "r1"), end("stopped"));
		expect(p.events).toBe(0);
		task(p, "r1:1", keyOf("b", "r1"), end("completed"));
		expect(runs(p.view()).get("b/r1")?.outcome).toBe("stopped");
	});

	it("E7: runs that name each other as parent end with the main thread's idle", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", byMain));
		task(p, "r1:1", ...start("b", "r1", under("a")));
		task(p, "r1:1", ...start("a", "r1", under("b")));
		idle(p);
		for (const run of p.view().taskRuns ?? [])
			expect(run).toMatchObject(lostWithRun);
	});

	it("E8: the pause a run is in when the main thread goes idle counts", () => {
		const p = pair();
		task(p, "r1:1", ...start("a", "r1", byMain));
		task(p, "r1:1", keyOf("a", "r1"), update({ paused: true }));
		p.advance(3_000);
		idle(p);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			...lostWithRun,
			paused: false,
			pausedMs: 3_000,
		});
	});
});

describe("[hyx7k.12] Codex background commands: item ids carry no order", () => {
	/** Process 7's first command, and a later one whose item id sorts before it. */
	const first = keyOf("7", "call_z");
	const again = keyOf("7", "call_a");
	const command = (key: TaskKey, more: Parameters<typeof start>[2] = {}) =>
		start(key.taskId, key.runId, {
			taskType: "local_bash",
			description: "pnpm dev",
			cwd: "/repo",
			...more,
		});

	it.each<{ by: string; report: (p: Pair) => void }>([
		{ by: "a start", report: (p) => task(p, "r1:1", ...command(again)) },
		{ by: "a list", report: (p) => list(p, "r1:1", [again]) },
	])("C1: $by of a process id used again opens a new run, and the earlier one ends", ({
		report,
	}) => {
		const p = pair("codex");
		task(p, "r1:1", ...command(first));
		report(p);
		expect(runs(p.view()).get("7/call_a")?.state).toBe("open");
		expect(runs(p.view()).get("7/call_z")).toMatchObject({
			outcome: "lost",
			reason: "off list",
		});
	});

	it("C1: a process id used again after its first run ended leaves that outcome alone", () => {
		const p = pair("codex");
		task(p, "r1:1", ...command(first));
		task(p, "r1:1", first, end("failed"));
		task(p, "r1:1", ...command(again));
		task(p, "r1:1", again, end("completed"));
		expect(p.view().taskRuns).toMatchObject([
			{ key: first, outcome: "failed" },
			{ key: again, outcome: "completed" },
		]);
	});

	it("C1: an end alone records its run, and ends the earlier one still open", () => {
		const p = pair("codex");
		task(p, "r1:1", ...command(first));
		task(p, "r1:1", again, end("completed"));
		expect(p.view().taskRuns).toMatchObject([
			{ key: first, outcome: "lost", reason: "off list" },
			{ key: again, outcome: "completed" },
		]);
	});

	it("C2: a frame without a run id names the task's latest run", () => {
		const p = pair("codex");
		task(p, "r1:1", ...command(first));
		task(p, "r1:1", ...command(again));
		task(p, "r1:1", keyOf("7"), end("completed"));
		expect(runs(p.view()).get("7/call_a")?.outcome).toBe("completed");
		expect(runs(p.view()).get("7/call_z")?.outcome).toBe("lost");
	});

	it("C3: a list naming two new runs of one task opens them as listed", () => {
		const p = pair("codex");
		list(p, "r1:1", [first, again]);
		expect(p.view().taskRuns).toMatchObject([
			{ key: first, state: "ended" },
			{ key: again, state: "open" },
		]);
	});

	it.each([
		"claude",
		"codex",
	] as const)("C5: a %s run keeps the directory its first start named", (provider) => {
		const p = pair(provider);
		task(p, "r1:1", ...command(first));
		task(p, "r1:1", ...command(first, { cwd: "/elsewhere" }));
		list(p, "r1:1", [first]);
		p.restart();
		expect(runs(p.view()).get("7/call_z")?.cwd).toBe("/repo");
	});

	it("C5: a run whose start names no directory has none", () => {
		const p = pair("codex");
		list(p, "r1:1", [first]);
		expect(runs(p.view()).get("7/call_z")).not.toHaveProperty("cwd");
	});

	it.each([
		{ order: "before", listFirst: false },
		{ order: "after", listFirst: true },
	])("C6: an end $order the list that omits its command ends the run once, by its outcome", ({
		listFirst,
	}) => {
		const p = pair("codex");
		task(p, "r1:1", ...command(first));
		list(p, "r1:1", [first]);
		if (listFirst) {
			list(p, "r1:1", []);
			expect(runs(p.view()).get("7/call_z")?.checking).toBe(true);
			p.advance(30_000);
		}
		task(p, "r1:1", first, end("completed"));
		if (!listFirst) list(p, "r1:1", []);
		p.advance(offList + 1);
		expect(runs(p.view()).get("7/call_z")).toMatchObject({
			state: "ended",
			checking: false,
			outcome: "completed",
		});
		expect(p.alarmAt).toBeUndefined();
	});

	it("C7: a Claude start below its task's latest run is still late", () => {
		const p = pair();
		task(p, "r1:1", ...command(first));
		task(p, "r1:1", ...command(again));
		expect([...runs(p.view()).keys()]).toEqual(["7/call_z"]);
	});
});

describe("[hyx7k.7] a stop resolves within 10 seconds", () => {
	const a = keyOf("a", "r1");
	const unconfirmed = {
		state: "ended",
		outcome: "lost",
		reason: "stop unconfirmed",
	};
	const one = (more: Parameters<typeof start>[2] = {}, p = pair()) => {
		task(p, "r1:1", ...start("a", "r1", more));
		return p;
	};
	const runA = (p: Pair) => runs(p.view()).get("a/r1");
	const lose = (p: Pair) =>
		p.step({
			verb: "settle",
			settlement: { kind: "process_lost", runnerId: "r1", retiredAt: p.now },
		});

	it.each([
		"open",
		"checking",
		"paused",
		"foreground",
	])("K1, K2, K7: a named Stop of a run that is %s leaves it stopping, not checking, until its deadline", (how) => {
		const p = one({ backgrounded: how !== "foreground" });
		if (how === "checking") list(p, "r1:1", []);
		if (how === "paused") task(p, "r1:1", a, update({ paused: true }));
		const stopped = stopTasks(p, [a]);
		assert(stopped.tag === "Accepted");
		expect(stopped.effects).toMatchObject([
			{ effect: { kind: "stop_task", key: a } },
		]);
		expect(runA(p)).toMatchObject({
			state: "stopping",
			checking: false,
			paused: how === "paused",
		});
		expect(p.alarmAt).toBe(p.now + stopWait);
		p.advance(stopWait - 1);
		expect(runA(p)?.state).toBe("stopping");
		const due = p.advance(1);
		assert(due.tag === "Accepted");
		expect(due.delisted).toEqual(["a"]);
		expect(runA(p)).toMatchObject(unconfirmed);
		expect(p.alarmAt).toBeUndefined();
	});

	it.each([
		{ outcome: "completed", reads: "completed" },
		{ outcome: "stopped", reads: "stopped" },
		{ outcome: "failed", reads: "stopped" },
	] as const)("K3, K6: a report of $outcome reads $reads in time, after the deadline, and after a daemon start past it", ({
		outcome,
		reads,
	}) => {
		for (const provider of ["claude", "codex"] as const)
			for (const when of ["in time", "after", "after a daemon start"]) {
				const p = one({}, pair(provider));
				stopTasks(p, [a]);
				if (when === "after") p.advance(stopWait);
				if (when === "after a daemon start") p.daemonStart(stopWait);
				if (when !== "in time") expect(runA(p)).toMatchObject(unconfirmed);
				if (when === "after a daemon start") p.started("r1:1", true);
				task(p, "r1:1", a, end(outcome));
				expect(runA(p)).toMatchObject({ state: "ended", outcome: reads });
				expect(runA(p)).not.toHaveProperty("reason");
				// F3: a real outcome is final.
				task(p, "r1:1", a, end("completed"));
				expect(runA(p)?.outcome).toBe(reads);
			}
	});

	it("K1: a task that completed before its Stop was decided is not stopped", () => {
		const p = one();
		task(p, "r1:1", ...start("b", "r1"));
		task(p, "r1:1", a, end("completed"));
		expect(stopTasks(p, [a]).tag).toBe("Rejected");
		expect(runA(p)).toMatchObject({ state: "ended", outcome: "completed" });
		expect(p.alarmAt).toBeUndefined();
	});

	it.each<{
		by: string;
		more?: Parameters<typeof start>[2];
		ends(p: Pair): void;
	}>([
		{ by: "its process", ends: lose },
		{ by: "its session", ends: sessionOver },
		{
			by: "a later run of its task",
			ends: (p) => task(p, "r1:1", ...start("a", "r2")),
		},
		{ by: "the main thread's idle", more: byMain, ends: (p) => idle(p) },
		{
			by: "its parent's end",
			more: under("p"),
			ends: (p) => task(p, "r1:1", keyOf("p", "r1"), end("completed")),
		},
	])("K5: a Stopping run ended by $by is stopped, which is final; one ended by its deadline first stays unconfirmed", ({
		more,
		ends,
	}) => {
		for (const first of ["end", "deadline"]) {
			const p = pair();
			task(p, "r1:1", ...start("p", "r1"));
			task(p, "r1:1", ...start("a", "r1", more));
			stopTasks(p, [a]);
			if (first === "deadline") p.advance(stopWait);
			ends(p);
			if (first === "deadline") {
				expect(runA(p)).toMatchObject(unconfirmed);
				continue;
			}
			expect(runA(p)).toMatchObject({ state: "ended", outcome: "stopped" });
			p.advance(stopWait);
			task(p, "r1:1", a, end("completed"));
			expect(runA(p)?.outcome).toBe("stopped");
		}
	});

	it("K7: a Stop naming an earlier run of a process id used again leaves the later one alone", () => {
		const p = one({}, pair("codex"));
		stopTasks(p, [a]);
		task(p, "r1:1", ...start("a", "r2"));
		expect(stopTasks(p, [a]).tag).toBe("Rejected");
		p.advance(stopWait);
		expect(runs(p.view()).get("a/r2")?.state).toBe("open");
	});

	it("K7, K8: all stops what is open in the background, once, and leaves what is stopping alone", () => {
		const p = one();
		task(p, "r1:1", ...start("b", "r1"));
		task(p, "r1:1", ...start("f", "r1", foreground));
		stopTasks(p, [a]);
		const { alarmAt } = p;
		p.advance(1_000);
		const all = stopTasks(p, "all");
		assert(all.tag === "Accepted");
		expect(all.effects).toMatchObject([{ effect: { key: keyOf("b", "r1") } }]);
		expect(p.alarmAt).toBe(alarmAt);
		expect(runs(p.view()).get("f/r1")?.state).toBe("open");
		for (const named of ["all", [a]] as const) {
			expect(stopTasks(p, named)).toMatchObject({
				tag: "Accepted",
				effects: [],
				alarmAt,
			});
			expect(p.events).toBe(0);
		}
		p.advance(stopWait - 1_000);
		expect(runA(p)).toMatchObject(unconfirmed);
		expect(runs(p.view()).get("b/r1")?.state).toBe("stopping");
	});

	it("K2, K3: a list that omits a Stopping run, or tasks turning Unknown, leave its deadline be", () => {
		const p = one();
		stopTasks(p, [a]);
		const { alarmAt } = p;
		list(p, "r1:1", []);
		p.observe("r1:2", { kind: "activity" });
		expect(p.view().tasks.tag).toBe("unknown");
		expect(runA(p)).toMatchObject({ state: "stopping", checking: false });
		expect(p.alarmAt).toBe(alarmAt);
		p.advance(stopWait);
		expect(runA(p)).toMatchObject(unconfirmed);
	});

	it("K9: ending the session ends its runner's runs stopped, and leaves a later runner's alone", () => {
		for (const replaced of [false, true]) {
			const p = one();
			p.step({
				verb: "control",
				control: { kind: "end", commandId: "end", deadlineAt: null },
			});
			p.step({
				verb: "control",
				control: {
					kind: "confirm_escalation",
					snapshotEntry: p.view().pendingConfirm?.snapshotEntry ?? 0,
				},
			});
			if (replaced) {
				p.started("r2:1");
				task(p, "r2:1", ...start("b", "r1"));
			}
			p.step({
				verb: "observe",
				observation: {
					tag: "Answer",
					token: "end:1" as SendToken,
					kind: "effect_outcome",
					outcome: { tag: "succeeded" },
					transmission: { commandId: "end", transmission: 1 },
				},
			});
			expect(runA(p)).toMatchObject({
				state: "ended",
				outcome: replaced ? "lost" : "stopped",
			});
			if (replaced) expect(runs(p.view()).get("b/r1")?.state).toBe("open");
		}
	});

	it("K9: a session its provider lost ends every run stopped, with no work to report lost", () => {
		const p = one();
		task(p, "r1:1", ...start("f", "r1", foreground));
		sessionOver(p);
		for (const run of p.view().taskRuns ?? []) {
			expect(run).toMatchObject({
				state: "ended",
				outcome: "stopped",
				reason: "Conduit ended the process",
			});
		}
		expect(p.view().lostWork).toEqual([]);
	});

	it("K10: a paused run's paused time ends when its stop does", () => {
		const p = one();
		task(p, "r1:1", a, update({ paused: true }));
		p.advance(2_000);
		stopTasks(p, [a]);
		p.advance(3_000);
		task(p, "r1:1", a, end("stopped"));
		expect(runA(p)).toMatchObject({
			outcome: "stopped",
			paused: false,
			pausedMs: 5_000,
		});
	});

	it("K11: ending the session still asks for a Stopping run; the Stop leaves that confirm good, and its deadline does not", () => {
		const ending = (p: Pair) =>
			p.step({
				verb: "control",
				control: { kind: "end", commandId: "end", deadlineAt: null },
			});
		const answer = (p: Pair, snapshotEntry = 0) =>
			p.step({
				verb: "control",
				control: { kind: "confirm_escalation", snapshotEntry },
			});
		for (const passed of [false, true]) {
			const p = one();
			stopTasks(p, [a]);
			ending(p);
			const asked = p.view().pendingConfirm;
			expect(asked?.tasks).toMatchObject({ tag: "live", tasks: [{ key: a }] });
			if (passed) p.advance(stopWait);
			expect(answer(p, asked?.snapshotEntry).tag).toBe(
				passed ? "Rejected" : "Accepted",
			);
		}
		const p = one();
		ending(p);
		const asked = p.view().pendingConfirm?.snapshotEntry;
		stopTasks(p, [a]);
		expect(answer(p, asked).tag).toBe("Accepted");
	});

	it.each([
		"before the Stop",
		"before it is sent",
		"after it is sent",
	])("K12: a retired runner's late report of a run nobody saw, %s, leaves the current runner's Stop wanted", (when) => {
		const p = pair("codex");
		const current = keyOf("42", "current-item");
		const late = () =>
			task(p, "r1:1", keyOf("42", "old-item"), end("completed"));
		p.started("r2:1");
		task(p, "r2:1", ...start("42", "current-item"));
		if (when === "before the Stop") late();
		const stopped = stopTasks(p, [current]);
		assert(stopped.tag === "Accepted");
		if (when === "before it is sent") late();
		expect(p.stopWanted(current)).toBe(true);
		const [issued] = stopped.effects;
		assert(issued?.tag === "Tokened");
		p.step({
			verb: "observe",
			observation: {
				tag: "Answer",
				token: issued.token,
				kind: "effect_outcome",
				outcome: { tag: "succeeded" },
			},
		});
		if (when === "after it is sent") late();
		expect(runs(p.view()).get("42/current-item")?.state).toBe("stopping");
		task(p, "r2:1", current, end("failed"));
		expect(runs(p.view()).get("42/current-item")?.outcome).toBe("stopped");
		expect(p.stopWanted(current)).toBe(false);
	});

	it("K13: a Stop never sent before its runner was replaced is not wanted, whether or not the task id is used again", () => {
		for (const again of [false, true]) {
			const p = one({}, pair("codex"));
			stopTasks(p, [a]);
			p.advance(stopWait);
			expect(p.stopWanted(a)).toBe(true);
			p.started("r2:1");
			if (again) task(p, "r2:1", ...start("a", "r2"));
			expect(runA(p)).toMatchObject(unconfirmed);
			expect(p.stopWanted(a)).toBe(false);
		}
	});

	/** r1:1's query is told to end; `opens` a task; then the provider says that session is over. */
	const endedAround = (
		provider: "claude" | "codex",
		opens: (p: Pair) => void,
	) => {
		const p = one({}, pair(provider));
		endSession(p);
		opens(p);
		sessionEnded(p);
		// K14: opened with nothing issued between it and the end_session.
		expect(runA(p)).toMatchObject({
			state: "ended",
			outcome: "stopped",
			reason: "Conduit ended the process",
		});
		return p;
	};
	const openAt = (label: string) => (p: Pair) => {
		p.observe(label, { kind: "activity" });
		task(p, label, ...start("b", "r1"));
	};
	const runB = (p: Pair) => runs(p.view()).get("b/r1");

	it.each([
		"claude",
		"codex",
	] as const)("K14, K15: a %s session's end stops what opened before it was asked for, and not what the next query opened", (provider) => {
		const p = endedAround(provider, openAt("r1:2"));
		expect(runB(p)?.state).toBe("open");
		// The next one covers it.
		endSession(p, "end-2");
		sessionEnded(p, "end-2");
		expect(runB(p)).toMatchObject({ state: "ended", outcome: "stopped" });
	});

	it.each<{ by: string; ends(p: Pair): void; reads: object }>([
		{
			by: "its own report",
			ends: (p) => task(p, "r1:1", keyOf("b", "r1"), end("completed")),
			reads: { outcome: "completed" },
		},
		{
			by: "the next query's list, which omits it",
			ends: (p) => {
				list(p, "r1:2", []);
				p.advance(offList);
			},
			reads: { outcome: "lost", reason: "off list" },
		},
		{
			by: "its process",
			ends: lose,
			reads: { outcome: "lost", reason: "process ended" },
		},
		{
			by: "its query's end",
			ends: (p) => queryEnds(p, true),
			reads: { outcome: "stopped", reason: "Conduit ended the process" },
		},
	])("K15: a run the old query opened after the end was asked for stays open until $by ends it", ({
		ends,
		reads,
	}) => {
		const p = endedAround("claude", openAt("r1:1"));
		expect(runB(p)?.state).toBe("open");
		ends(p);
		expect(runB(p)).toMatchObject({ state: "ended", ...reads });
	});

	it("K15: a foreground one ends with what waits for it", () => {
		const p = endedAround("claude", (opening) => {
			task(opening, "r1:1", ...start("b", "r1", byMain));
			task(opening, "r1:1", ...start("c", "r1", under("a")));
		});
		// Its parent was stopped by the end itself.
		expect(runs(p.view()).get("c/r1")).toMatchObject({
			outcome: "stopped",
			reason: "Run ended",
		});
		expect(runB(p)?.state).toBe("open");
		idle(p, true);
		expect(runB(p)).toMatchObject({ outcome: "stopped", reason: "Run ended" });
	});

	it("K14: a run an earlier build recorded, with no issue order, is one from before the end", () => {
		const earlier = driver(
			{
				initialSessionLedgerState: decider.initialSessionLedgerState,
				decide: decider.decide,
				viewLedger: decider.viewLedger,
				evolve: (
					state: decider.SessionLedgerState,
					event: decider.LedgerEvent,
				) =>
					decider.evolve(
						state,
						decider.recordsEvent(
							decider.eventChanges(event).map((change) => {
								if (change.kind !== "taskRun" || change.value === null)
									return change;
								const { seq: _seq, ...value } = change.value;
								return { ...change, value };
							}),
						),
					),
			},
			"claude",
			"earlier",
		);
		const p = {
			view: earlier.view,
			step: (command: LedgerCommand) => earlier.step(command, 1_000),
		};
		p.step({
			verb: "settle",
			settlement: { kind: "process_started", label: "r1:1", reattached: false },
		});
		const [key, event] = start("a", "r1");
		p.step({
			verb: "observe",
			observation: {
				tag: "Unsolicited",
				label: "r1:1",
				eventId: "e1",
				kind: "task_event",
				key,
				event,
			},
		});
		endSession(p);
		sessionEnded(p);
		expect(runs(p.view()).get("a/r1")).toMatchObject({
			state: "ended",
			outcome: "stopped",
		});
	});
});

describe("[hyx7k.8] a provider process's end says whether Conduit asked for it", () => {
	const a = keyOf("a", "r1");
	const runA = (p: Pair) => runs(p.view()).get("a/r1");
	const background = (p: Pair, taskId: string, label = "r1:1") =>
		task(p, label, ...start(taskId, "r1"));
	/** The four ways a run can be open when its process goes. */
	const openFour = () => {
		const p = pair();
		background(p, "a");
		background(p, "stopping");
		task(
			p,
			"r1:1",
			...start("fg", "r1", { backgrounded: false, awaitedBy: "main" }),
		);
		task(
			p,
			"r1:1",
			...start("beneath", "r1", {
				backgrounded: false,
				awaitedBy: "parent",
				parentTaskId: "fg",
			}),
		);
		stopTasks(p, [keyOf("stopping", "r1")]);
		return p;
	};

	it.each<{ how: string; ends(p: Pair): void; lost: boolean; reason: string }>([
		{
			how: "its query's process dies",
			ends: (p) => queryEnds(p, false),
			lost: true,
			reason: "process ended",
		},
		{
			how: "Conduit ends its query",
			ends: (p) => queryEnds(p, true),
			lost: false,
			reason: "Conduit ended the process",
		},
		...([undefined, "process ended"] as const).map((cause) => ({
			how: `its runner is lost, cause ${cause ?? "never stored"}`,
			ends: (p: Pair) => processLost(p, cause),
			lost: true,
			reason: "process ended",
		})),
		...(["runner exited idle", "Conduit ended the process"] as const).map(
			(cause) => ({
				how: `its runner is gone because ${cause}`,
				ends: (p: Pair) => processLost(p, cause),
				lost: false,
				reason: cause,
			}),
		),
	])("Q1, Q2, Q9: every run ends at once when $how", ({
		ends,
		lost,
		reason,
	}) => {
		const p = openFour();
		ends(p);
		expect(
			[...runs(p.view())].map(([key, run]) => [key, run.outcome, run.reason]),
		).toEqual([
			["a/r1", lost ? "lost" : "stopped", reason],
			["stopping/r1", "stopped", reason],
			["fg/r1", lost ? "lost" : "stopped", reason],
			["beneath/r1", lost ? "lost" : "stopped", reason],
		]);
		expect(p.alarmAt).toBeUndefined();
	});

	it("Q3: a real outcome that lands late replaces lost, and leaves an asked end stopped", () => {
		for (const asked of [false, true]) {
			const p = pair();
			background(p, "a");
			queryEnds(p, asked);
			task(p, "r1:1", a, end("completed"));
			expect(runA(p)?.outcome).toBe(asked ? "stopped" : "completed");
		}
	});

	it("Q4: a query's end, then its runner's loss, ends a run once and keeps the first reason", () => {
		for (const [asked, reason] of [
			[false, "process ended"],
			[true, "Conduit ended the process"],
		] as const) {
			const p = pair();
			background(p, "a");
			queryEnds(p, asked);
			const ended = runA(p);
			queryEnds(p, !asked);
			processLost(p, "runner exited idle");
			p.started("r2:1");
			expect(runA(p)).toEqual(ended);
			expect(ended?.reason).toBe(reason);
		}
	});

	it("Q4: a runner lost with its cause keeps it when another runner starts", () => {
		const p = pair();
		background(p, "a");
		processLost(p, "runner exited idle");
		p.started("r2:1");
		expect(runA(p)).toMatchObject({
			outcome: "stopped",
			reason: "runner exited idle",
		});
	});

	it("Q5, Q6: an end told after a reattach ends the old query's runs, and the new one's list is still awaited", () => {
		const p = pair();
		background(p, "a");
		p.started("r1:2", true);
		expect(runA(p)).toMatchObject({ state: "open", checking: true });
		queryEnds(p, false, "r1:1");
		expect(runA(p)).toMatchObject({ outcome: "lost", reason: "process ended" });
		expect(p.view().tasks).toMatchObject({ tag: "unknown", label: "r1:2" });
		background(p, "b", "r1:2");
		confirm(p, "r1:2");
		expect(shown(p.view())).toEqual(["b/r1"]);
	});

	it("Q5: an end told at the label a reattach left Unknown settles it", () => {
		const p = pair();
		background(p, "a");
		p.started("r1:1", true);
		queryEnds(p, false);
		expect(p.view().tasks).toEqual({ tag: "none" });
		expect(p.view().lostWork).toMatchObject([{ tag: "known", tasks: [{}] }]);
	});

	it("Q6: the next query starts with no tasks, Known, when the last one said it was over, and Unknown when it did not", () => {
		for (const told of [true, false]) {
			const p = pair();
			background(p, "a");
			if (told) queryEnds(p, true);
			p.observe("r1:2", { kind: "activity" });
			expect(p.view().tasks.tag).toBe(told ? "none" : "unknown");
			background(p, "b", "r1:2");
			expect(runs(p.view()).get("b/r1")).toMatchObject({
				state: "open",
				checking: !told,
			});
		}
	});

	it("Q6: a query over before it said anything leaves the next one Known too", () => {
		const p = pair();
		background(p, "a");
		queryEnds(p, true);
		queryEnds(p, true, "r1:2");
		p.observe("r1:3", { kind: "activity" });
		expect(p.view()).toMatchObject({ tasks: { tag: "none" }, lostWork: [] });
	});

	it("Q7: work lost with a query is filed once, under that query, whatever comes after", () => {
		const p = pair();
		background(p, "a");
		queryEnds(p, false);
		const first = {
			tag: "known",
			label: "r1:1",
			tasks: [{ key: a }],
		};
		expect(p.view().lostWork).toMatchObject([first]);
		background(p, "b", "r1:2");
		expect(p.view().lostWork).toMatchObject([first]);
		queryEnds(p, false, "r1:2");
		const both = [
			first,
			{ tag: "known", label: "r1:2", tasks: [{ key: keyOf("b", "r1") }] },
		];
		expect(p.view().lostWork).toMatchObject(both);
		processLost(p, "process ended");
		p.started("r2:1");
		p.restart();
		expect(p.view().lostWork).toMatchObject(both);
	});

	it("Q7: work Conduit ended is not lost work, but a list nobody could name still may be", () => {
		const p = pair();
		background(p, "a");
		queryEnds(p, true);
		expect(p.view().lostWork).toEqual([]);
		background(p, "b", "r1:2");
		list(p, "r1:2", [keyOf("b", "r1"), keyOf("p")]);
		queryEnds(p, true, "r1:2");
		expect(p.view()).toMatchObject({
			tasks: { tag: "none" },
			lostWork: [{ tag: "unknown", label: "r1:2" }],
		});
	});

	it("Q8: the end of a query whose runner is retired, or never started, changes nothing", () => {
		const p = pair();
		background(p, "a");
		p.started("r2:1");
		background(p, "b", "r2:1");
		const before = p.view();
		queryEnds(p, false, "r1:1");
		queryEnds(p, false, "r3:1");
		expect(p.events).toBe(0);
		expect(p.view()).toEqual(before);
	});

	it("Q10: a turn is still running after its query's end, and its own result ends it", () => {
		const p = pair();
		wake(p);
		queryEnds(p, false);
		expect(p.view().active).toBeDefined();
		wakeEnds(p, "error");
		expect(p.endedRuns).toMatchObject([{ outcome: "error" }]);
	});
});

/** hyx7k.9: Q11 is about the query's end alone, not about the note its Run took. */
const unnoted = ({
	view: { unreadNotes: _unread, ...view },
	...said
}: Pair["told"][number]) => ({
	...said,
	view: {
		...view,
		taskRuns: view.taskRuns?.map(({ restartNote: _note, ...run }) => run),
	},
});

describe("[hyx7k.9] the Restart Note (F7)", () => {
	const lose = (p: Pair, ...taskIds: string[]) => {
		for (const taskId of taskIds) task(p, "r1:1", ...start(taskId, "r1"));
		queryEnds(p, false);
	};
	/** A message whose Run takes the note, handed to the runner. */
	const send = (p: Pair, inputId: string, runnerId = "r1") => {
		const runId = requestRun(p, inputId, "queue", `note-${inputId}`);
		dispatch(p, runId, runnerId);
		return runId;
	};

	it("T1: every open run that is not ambient enters it, and none that ended or was being stopped", () => {
		const p = pair();
		task(p, "r1:1", ...start("fg", "r1", { backgrounded: false }));
		task(p, "r1:1", ...start("child", "r1", { parentTaskId: "fg" }));
		task(p, "r1:1", ...start("off", "r1"));
		task(p, "r1:1", ...start("ambient", "r1", { ambient: true }));
		task(p, "r1:1", ...start("monitor", "r1", { taskType: "monitor" }));
		task(p, "r1:1", ...start("done", "r1"));
		task(p, "r1:1", keyOf("done", "r1"), end("completed"));
		list(p, "r1:1", [keyOf("fg", "r1"), keyOf("child", "r1")]);
		task(p, "r1:1", ...start("stopping", "r1"));
		stopTasks(p, [keyOf("stopping", "r1")]);
		processLost(p, "process ended");
		expect(noted(p.view())).toEqual({
			"fg/r1": "pending",
			"child/r1": "pending",
			"off/r1": "pending",
			"monitor/r1": "pending",
		});
		const held = runs(p.view());
		expect(held.get("fg/r1")?.restartNote).toEqual({ work: true });
		expect(held.get("monitor/r1")?.restartNote).toEqual({ work: false });
	});

	it("T1: no other end of a run starts one", () => {
		const ends: readonly ((p: Pair) => unknown)[] = [
			(p) => queryEnds(p, true),
			(p) => processLost(p, "runner exited idle"),
			(p) => processLost(p, "Conduit ended the process"),
			(p) => sessionOver(p),
			(p) => {
				list(p, "r1:1", []);
				p.advance(offList);
			},
		];
		for (const over of ends) {
			const p = pair();
			task(p, "r1:1", ...start("a", "r1"));
			over(p);
			expect(runs(p.view()).get("a/r1")?.state).toBe("ended");
			expect(noted(p.view())).toEqual({});
		}
	});

	it("T2: a second death before the message adds its runs to the same note", () => {
		const p = pair();
		lose(p, "a");
		task(p, "r1:2", ...start("b", "r1"));
		processLost(p);
		expect(noted(p.view())).toEqual({ "a/r1": "pending", "b/r1": "pending" });
		const runId = send(p, "one", "r2");
		expect(noted(p.view())).toEqual({ "a/r1": runId, "b/r1": runId });
	});

	it("T3: a run whose outcome comes before the message leaves it, and the last one takes it away", () => {
		const p = pair();
		lose(p, "a", "b");
		task(p, "r1:1", keyOf("a", "r1"), end("completed"));
		expect(noted(p.view())).toEqual({ "b/r1": "pending" });
		task(p, "r1:1", keyOf("b", "r1"), end("failed"));
		expect(noted(p.view())).toEqual({});
	});

	it("T4: a Run that told it ends it, and one that does not take it leaves it", () => {
		const p = pair();
		lose(p, "a");
		const plain = requestRun(p, "command");
		dispatch(p, plain);
		terminal(p, plain);
		wake(p);
		wakeEnds(p);
		expect(noted(p.view())).toEqual({ "a/r1": "pending" });
		terminal(p, send(p, "one"));
		expect(noted(p.view())).toEqual({});
		expect(p.view().unreadNotes).toBeUndefined();
	});

	it("T5, T9: a Run whose agent never had it gives it back, and says so", () => {
		const p = pair();
		lose(p, "a");
		const refused = send(p, "one");
		answer(p, refused, { kind: "run_released", reason: "NotSent" });
		terminal(p, refused, "error");
		expect(noted(p.view())).toEqual({ "a/r1": "pending" });
		const stopped = requestRun(p, "two", "queue", "note-two");
		terminal(p, stopped, "interrupted");
		expect(noted(p.view())).toEqual({ "a/r1": "pending" });
		expect(p.view().unreadNotes).toEqual(["note-one", "note-two"]);
	});

	it("T10: a Stop settles a Run while its send is held, and its release then says it told nothing", () => {
		const p = pair();
		lose(p, "a");
		const stopped = send(p, "one");
		stop(p);
		terminal(p, stopped, "interrupted");
		expect(noted(p.view())).toEqual({});
		// A message sent meanwhile has nothing to take.
		terminal(p, requestRun(p, "two"));
		p.restart();
		answer(p, stopped, { kind: "run_released", reason: "NotSent" });
		expect(noted(p.view())).toEqual({ "a/r1": "pending" });
		expect(p.view().unreadNotes).toEqual(["note-one"]);
		const next = send(p, "three");
		expect(noted(p.view())).toEqual({ "a/r1": next });
		terminal(p, next);
		expect(noted(p.view())).toEqual({});
	});

	it("T10: an ended Run's agent turns out to have had it", () => {
		const p = pair();
		lose(p, "a");
		const runId = send(p, "one");
		answer(p, runId, { kind: "run_released", reason: "NotSent" });
		terminal(p, runId, "error");
		expect(noted(p.view())).toEqual({ "a/r1": "pending" });
		p.restart();
		answer(p, runId, { kind: "input_accepted" });
		expect(noted(p.view())).toEqual({});
		expect(p.view().unreadNotes).toBeUndefined();
	});

	it("T5: a Run whose process dies unasked gives it back at its end, with what that death lost", () => {
		const p = pair();
		lose(p, "a");
		const runId = send(p, "one");
		task(p, "r1:2", ...start("b", "r1"));
		queryEnds(p, false, "r1:2");
		expect(noted(p.view())).toEqual({ "a/r1": runId, "b/r1": "pending" });
		terminal(p, runId, "error");
		expect(noted(p.view())).toEqual({ "a/r1": "pending", "b/r1": "pending" });
		expect(p.view().unreadNotes).toBeUndefined();
	});

	it("T5: a run lost on the Run's way, or after it told the agent, is told by the next", () => {
		const p = pair();
		lose(p, "a");
		const runId = requestRun(p, "one", "queue", "note-one");
		task(p, "r1:2", ...start("b", "r1"));
		processLost(p);
		dispatch(p, runId, "r2");
		terminal(p, runId);
		expect(noted(p.view())).toEqual({ "b/r1": "pending" });
	});

	it("T6: the session's end drops it, whether a Run was taking it or not", () => {
		for (const taken of [false, true]) {
			const p = pair();
			lose(p, "a");
			if (taken) send(p, "one");
			sessionOver(p);
			expect(noted(p.view())).toEqual({});
			if (taken) terminal(p, "main-one", "error");
			expect(noted(p.view())).toEqual({});
		}
	});

	it("T7: whether a run was work is what it was at its process's death", () => {
		// The reference model has no servers, so the decider stands alone here.
		const d = driver(decider, "claude", "reference");
		const settle = (
			settlement: Extract<LedgerCommand, { verb: "settle" }>["settlement"],
		) => d.step({ verb: "settle", settlement }, 100);
		const key = keyOf("a", "r1");
		const server = { pid: 1, startedAt: 1, port: 3000 };
		settle({ kind: "process_started", label: "r1:1", reattached: false });
		const [, event] = start("a", "r1", { taskType: "local_bash" });
		d.step(
			{
				verb: "observe",
				observation: {
					tag: "Unsolicited",
					label: "r1:1",
					eventId: "e1",
					kind: "task_event",
					key,
					event,
				},
			},
			100,
		);
		settle({
			kind: "server_seen",
			server,
			command: "vite",
			cwd: "/",
			taskKey: key,
			source: "detected",
		});
		settle({ kind: "query_ended", label: "r1:1", asked: false });
		settle({ kind: "server_gone", server });
		expect(d.view().taskRuns?.[0]?.restartNote).toEqual({ work: false });
	});

	it("T8: a restart keeps it and the Run taking it", () => {
		const p = pair();
		lose(p, "a");
		p.restart();
		const runId = send(p, "one");
		p.restart();
		expect(noted(p.view())).toEqual({ "a/r1": runId });
		terminal(p, runId);
		expect(noted(p.view())).toEqual({});
	});
});

describe.each([
	"claude",
	"codex",
] as const)("[hyx7k.4, hyx7k.8, hyx7k.9, hyx7k.12] %s Task Runs: generated evidence agrees with the oracle and keeps F2-F10", (provider) => {
	it("holds over repeated, missing, late and out-of-order reports, confirmations, alarms, main Runs, Stops, query ends, raises, reattaches, same-label reconnects, lost runners, restarts and daemon starts", () => {
		fc.assert(
			fc.property(traceArb, (actions) => {
				runTrace(provider, actions);
			}),
			{
				numRuns: 300,
				examples: [
					// T9: the session ends under a queued message with a note, so its send ends it.
					[
						[
							{ t: "start", task: "a", run: "r1", bg: true },
							{ t: "wake" },
							{ t: "queryEnds", asked: false, older: false },
							{ t: "input", notes: true },
							{ t: "sessionOver" },
							{ t: "refuse" },
						],
					],
				],
			},
		);
	});

	// test-waits-allow timeout-override: replays each of 300 histories three times: 6s alone, 10 to 13s in a commit hook's unit run on a loaded host, so 60s.
	it("Q11: with no run open, a query's end does the same whether or not Conduit asked for it", () => {
		fc.assert(
			fc.property(
				traceArb,
				fc.boolean(),
				fc.array(actionArb, { maxLength: 5 }),
				(actions, older, after) => {
					const { view } = runTrace(provider, actions);
					fc.pre(
						[...runs(view()).values()].every(({ state }) => state === "ended"),
					);
					const toldWhen = (asked: boolean) =>
						runTrace(provider, [
							...actions,
							{ t: "queryEnds", asked, older },
							...after,
						]).told.map(unnoted);
					expect(toldWhen(false)).toEqual(toldWhen(true));
				},
			),
			{ numRuns: 300 },
		);
	}, 60_000);
});

describe.each([
	"claude",
	"codex",
] as const)("[hyx7k.4, hyx7k.12] F12: the order %s reports in changes no run's final outcome", (provider) => {
	/** A task's runs, in the order they open: Codex's item ids sort the other way here. */
	const openOrder = provider === "claude" ? runIds : [...runIds].reverse();
	/** A bare frame leaves its run's id out. */
	type Beat =
		| { readonly t: "told"; readonly frame: Frame; readonly bare: boolean }
		| { readonly t: "wait" };
	/**
	 * Each run's own frames (a start, maybe a pause, a resume and a rename, then maybe its outcome:
	 * without one its task's last run stays open and an earlier one is overtaken), some without their run id; lists naming each task's latest
	 * started run or else its first planned one; and waits past the off-list grace.
	 */
	const planArb = fc
		.tuple(
			fc.subarray(
				tasks.flatMap((taskId) =>
					openOrder.map((runId) => keyOf(taskId, runId)),
				),
				{ minLength: 1 },
			),
			fc.func(fc.constantFrom("completed", "failed", "stopped", "open")),
			fc.func(fc.subarray(["pause", "resume", "rename"] as const)),
			fc.func(fc.boolean()),
			fc.array(fc.nat(100), { maxLength: 4 }),
			fc.array(fc.nat(100), { maxLength: 3 }),
		)
		.map(([keys, outcomeOf, updatesOf, bareOf, listCuts, waitCuts]) => {
			const own = (taskId: string) =>
				keys.filter((key) => key.taskId === taskId);
			const plan = keys.map((key) => {
				const drawn = outcomeOf(id(key));
				const outcome =
					drawn === "open" && own(key.taskId).at(-1) !== key ? "lost" : drawn;
				const named = { task: key.taskId, run: key.runId };
				const patches = {
					pause: update({ paused: true }),
					resume: update({ paused: false }),
					rename: update({ description: `renamed ${id(key)}` }),
				};
				const frames: Frame[] = [
					{ t: "start", ...named, bg: true },
					...updatesOf(id(key)).map(
						(name): Frame => ({ t: "update", ...named, patch: patches[name] }),
					),
				];
				if (outcome !== "open" && outcome !== "lost")
					frames.push({ t: "end", ...named, outcome });
				return { key, outcome, frames };
			});
			const flat = plan.flatMap(({ frames }) => frames);
			const listAt = (cut: number): Frame => {
				const started = flat
					.slice(0, cut)
					.flatMap((frame) =>
						frame.t === "start" ? [keyOf(frame.task, frame.run)] : [],
					);
				return {
					t: "list",
					keys: tasks.flatMap((taskId) => {
						const named =
							started.filter((key) => key.taskId === taskId).at(-1) ??
							own(taskId)[0];
						return named === undefined ? [] : [named];
					}),
				};
			};
			const at = (cut: number) => cut % (flat.length + 1);
			const beats = [...flat, undefined].flatMap((frame, index): Beat[] => [
				...listCuts
					.filter((cut) => at(cut) === index)
					.map(() => ({
						t: "told" as const,
						frame: listAt(index),
						bare: false,
					})),
				...waitCuts
					.filter((cut) => at(cut) === index)
					.map(() => ({ t: "wait" as const })),
				...(frame === undefined
					? []
					: [
							{
								t: "told" as const,
								frame,
								bare: frame.t !== "start" && bareOf(index),
							},
						]),
			]);
			return { plan, beats };
		});
	const about = (frame: Frame): readonly TaskKey[] =>
		frame.t === "list" ? frame.keys : [keyOf(frame.task, frame.run)];
	/**
	 * A shuffle that keeps causality, by the plan's order: a run id does not exist before its task's earlier runs
	 * started, so neither its frames nor a list naming it come first. A bare frame comes while its
	 * run is its task's latest: at any other time it says something about another run.
	 */
	const causal = (
		plan: readonly { key: TaskKey }[],
		beats: readonly Beat[],
		order: readonly number[],
	): Beat[] => {
		const pending = beats
			.map((beat, index) => ({
				beat,
				rank: order[index % order.length] ?? 0,
			}))
			.sort((a, b) => a.rank - b.rank)
			.map(({ beat }) => beat);
		const startedRuns = new Set<string>();
		const place = (key: TaskKey) =>
			plan.findIndex(({ key: planned }) => id(planned) === id(key));
		const ready = (beat: Beat) =>
			beat.t === "wait" ||
			about(beat.frame).every(
				(key) =>
					plan.every(
						({ key: other }) =>
							other.taskId !== key.taskId ||
							startedRuns.has(id(other)) ||
							(beat.bare
								? place(other) > place(key)
								: place(other) >= place(key)),
					) &&
					!pending.some(
						(waiting) =>
							waiting.t === "told" &&
							waiting.bare &&
							about(waiting.frame).some(
								(bare) =>
									bare.taskId === key.taskId && place(bare) < place(key),
							),
					),
			);
		const out: Beat[] = [];
		while (pending.length > 0) {
			const [beat] = pending.splice(pending.findIndex(ready), 1);
			assert(beat);
			if (beat.t === "told" && beat.frame.t === "start")
				startedRuns.add(id(keyOf(beat.frame.task, beat.frame.run)));
			out.push(beat);
		}
		return out;
	};
	const finalRuns = (beats: readonly Beat[]) => {
		const p = pair(provider);
		for (const beat of beats) {
			if (beat.t === "wait") {
				p.advance(offList + 1);
				continue;
			}
			const { frame, bare } = beat;
			p.observe(
				"r1:1",
				evidenceOf(
					bare && frame.t !== "list" ? { ...frame, run: undefined } : frame,
					p.now,
				),
			);
		}
		return runs(p.view());
	};
	// test-waits-allow timeout-override: 300 pairs of whole histories: 2s alone, past 10s in a commit hook's unit run on a loaded host, so 60s.
	it("holds for every causal shuffle, lists, frames without a run id and alarms included", () => {
		fc.assert(
			fc.property(
				planArb,
				fc.array(fc.nat(100), { minLength: 1, maxLength: 30 }),
				({ plan, beats }, order) => {
					const inOrder = finalRuns(beats);
					const shuffled = finalRuns(causal(plan, beats, order));
					for (const { key, outcome } of plan) {
						if (outcome === "open") {
							expect(inOrder.get(id(key))).toMatchObject({
								state: "open",
								checking: false,
							});
							continue;
						}
						for (const held of [inOrder, shuffled]) {
							const run = held.get(id(key));
							expect(run).toMatchObject({ state: "ended", outcome });
							expect(run?.reason).toBe(
								outcome === "lost" ? "off list" : undefined,
							);
						}
					}
					expect([...shuffled.keys()].sort()).toEqual(
						[...inOrder.keys()].sort(),
					);
				},
			),
			{ numRuns: 300 },
		);
	}, 60_000);
});
