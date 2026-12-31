import { Schema } from "effect";
import type { ProcessEndCause } from "../../contracts/stored-event.js";
import type {
	ActiveRunView,
	Consumption,
	DecideContext,
	Decision,
	EndReason,
	Evidence,
	InputPlacement,
	InputState,
	InteractionView,
	InterruptBy,
	IssuedEffect,
	Label,
	LedgerCommand,
	LedgerTaskRun,
	LedgerView,
	LostWork,
	NativeCommandView,
	ProviderDecisionRules,
	ProviderKind,
	RunEffect,
	RunEnded,
	SendToken,
	Server,
	Settlement,
	Silence,
	SilenceReading,
	Task,
	TaskKey,
	TaskRunEvent,
	TaskRunReason,
	TasksView,
	Transport,
	Unsolicited,
} from "./run-ledger-model.js";
import { Evidence as EvidenceSchema, ledgerTask } from "./run-ledger-model.js";
import { nativePolicies } from "./run-ledger-policy-adapters.js";
import {
	applyChanges,
	type Book,
	type Change,
	diffBook,
	type Exec,
	type FoldItem,
	type Interaction,
	type LiveRunner,
	type NativeCommandRec,
	type Probe,
	type Run,
	type Send,
	type StopItem,
	type TaskRun,
	type Tx,
	type Value,
} from "./run-ledger-records.js";

declare const stateBrand: unique symbol;
declare const eventBrand: unique symbol;
export type SessionLedgerState = { readonly [stateBrand]: true };
export type LedgerEvent = { readonly [eventBrand]: true };

// ---------------------------------------------------------------------------------------------
// Book (3.3): evidence and conduit's decisions, each once. Only `record` writes it, on a draft
// copy, so every public function stays pure.

type StartEffect = Extract<RunEffect, { kind: "start" }>;
type SteerEffect = Extract<RunEffect, { kind: "steer" }>;
type ProbeEffect = Extract<RunEffect, { kind: "probe" }>;
type ControlEffect = Extract<
	RunEffect,
	{
		kind:
			| "interrupt"
			| "end_session"
			| "cancel_request"
			| "deliver_answer"
			| "stop_task"
			| "send_native_command";
	}
>;
type SendEffect = StartEffect | SteerEffect | ProbeEffect | ControlEffect;

/**
 * One step of a decision (3.2): a fact (the command with the time and policy it is decided under)
 * or a decision `reconcile` made from the views. Steps stay inside decide; only the legacy log
 * stored them, with the ids each fact minted.
 */
type Entry =
	| {
			readonly kind: "fact";
			readonly command: LedgerCommand;
			readonly now: number;
			readonly policy: DecideContext["policy"];
			readonly ids?: readonly string[];
	  }
	| ({ readonly kind: "end"; readonly runId: string } & Pick<
			RunEnded,
			"outcome" | "reason"
	  >)
	| { readonly kind: "unlaunch"; readonly runId: string }
	| { readonly kind: "release" };
type Fact = Extract<Entry, { kind: "fact" }>;
/** A fact's minting: decide draws ids from ctx.newId, the legacy fold replays the entry's (3.12). */
interface Step {
	readonly newId: () => string;
	readonly effects: IssuedEffect[];
	/** The provider task ids whose last open run an off-list alarm ended (8.3). */
	readonly delisted: string[];
	/** D64: the silences this decision noticed. */
	readonly silences: Silence[];
	/** D64: the notice row ids this decision withdrew; ids are minted from `sequence`. */
	readonly withdrawn: string[];
	readonly sequence: number;
}

type Outcome =
	| { readonly tag: "Changed" }
	| { readonly tag: "Noop"; readonly diagnostic?: string | undefined }
	| { readonly tag: "Rejected"; readonly diagnostic: string };
const changed: Outcome = { tag: "Changed" };
const sameServer = (a: Server["key"], b: Server["key"]) =>
	a.pid === b.pid && a.startedAt === b.startedAt && a.port === b.port;
const noop = (diagnostic?: string): Outcome => ({ tag: "Noop", diagnostic });
const rejected = (diagnostic: string): Outcome => ({
	tag: "Rejected",
	diagnostic,
});

const transportRank = {
	Issued: 0,
	Retrying: 1,
	Failed: 2,
	Unknown: 3,
	Sent: 4,
} as const;
const consumptionRank = {
	None: 0,
	NotConsumed: 1,
	Observed: 2,
	Accepted: 3,
} as const;

/** 3.5: each chain merges by join (maximum). */
function joinTransport(a: Transport, b: Transport): Transport {
	if (a.tag === "Retrying" && b.tag === "Retrying")
		return { tag: "Retrying", at: Math.min(a.at, b.at) };
	if (a.tag === "Failed" && b.tag === "Failed")
		return { tag: "Failed", code: a.code < b.code ? a.code : b.code };
	return transportRank[b.tag] > transportRank[a.tag] ? b : a;
}
function joinConsumption(a: Consumption, b: Consumption): Consumption {
	if (a.tag === "NotConsumed" && b.tag === "NotConsumed")
		return a.why < b.why ? a : b;
	return consumptionRank[b.tag] > consumptionRank[a.tag] ? b : a;
}

/** L1: split at the last `:` when a decimal querySeq follows. */
function splitLabel(label: Label): { runnerId: string; querySeq: number } {
	const at = label.lastIndexOf(":");
	const suffix = label.slice(at + 1);
	return at >= 0 && /^\d+$/.test(suffix)
		? { runnerId: label.slice(0, at), querySeq: Number(suffix) }
		: { runnerId: label, querySeq: 0 };
}

function value(tx: Tx): Value {
	if (tx.consumption.tag === "Observed" || tx.consumption.tag === "Accepted")
		return "reached";
	return tx.unheld || tx.notSent || tx.released || tx.resumeRejected
		? "never"
		: "possibly";
}
function unconsumed(tx: Tx): boolean {
	if (value(tx) !== "possibly") return false;
	return tx.consumption.tag === "NotConsumed"
		? tx.consumption.why !== "released"
		: tx.retryable || tx.permanent !== undefined;
}
function seal(tx: Tx): void {
	tx.sealed ??= { value: value(tx), unconsumed: unconsumed(tx) };
}
const sealedValue = (tx: Tx): Value => tx.sealed?.value ?? value(tx);
/** D52, D53: its input may be with the agent, by the current value, so a late release counts. */
const handedOver = (tx: Tx) => value(tx) !== "never" && !unconsumed(tx);

/** 3.5, 8.4: a stop_task acts while its task's run does; with none held, while tasks are unknown. */
const stopTaskMayAct = (book: Book, key: TaskKey) => {
	const run = heldRun(book, key);
	return run === undefined
		? taskView(book).tag === "unknown"
		: run.state !== "Ended";
};
/** 3.5 mayStillAct; a probe only reads, so its work has always ended (8.3, D31). */
function mayStillAct(book: Book, send: Send, tx: Tx): boolean {
	const effect = send.effect;
	if (tx.ended !== undefined || effect.kind === "probe") return false;
	// 3.10: an answer's work ends when its interaction resolves.
	if (
		effect.kind === "deliver_answer" &&
		interactionOf(book, effect.interactionId)?.resolved !== false
	)
		return false;
	if (effect.kind === "stop_task" && !stopTaskMayAct(book, effect.key))
		return false;
	// 8.5: a native command's work ends at its completion, cancellation or failure. Gap (CONTRACT.md
	// 2930-2934): Codex sends no receipts, so only coverage or a permanent outcome finishes its send.
	if (effect.kind === "send_native_command") {
		const state = book.nativeCommands.find(
			(item) => item.commandId === effect.commandId,
		)?.state;
		if (
			state === undefined ||
			state === "Completed" ||
			state === "Cancelled" ||
			state === "Failed"
		)
			return false;
	}
	// D59: a runner provider's interrupt is no fence member; its work ends with the Run it names.
	if (
		effect.kind === "interrupt" &&
		!rules(book).fences(effect) &&
		findRun(book, effect.runId)?.phase !== "Interrupting"
	)
		return false;
	switch (tx.consumption.tag) {
		case "Accepted":
		case "Observed":
			return true;
		case "NotConsumed":
			return false;
		case "None":
			return tx.transport.tag !== "Retrying" && tx.transport.tag !== "Failed";
	}
}

const findRun = (book: Book, runId: string | null | undefined) =>
	runId === null || runId === undefined
		? undefined
		: book.runs.find((run) => run.runId === runId);
/** The sends of the Run's current execution (3.6). */
const runSends = (book: Book, run: Run) =>
	book.sends.filter(
		(send) => send.runId === run.runId && send.exec === run.exec.n,
	);
const isStart = (send: Send): send is Send<StartEffect> =>
	send.effect.kind === "start";
/** A start or steer: a send that delivers an input (3.6, 3.9). */
const delivers = (send: Send): send is Send<StartEffect | SteerEffect> =>
	send.effect.kind === "start" || send.effect.kind === "steer";
/** Its starts and steers (3.6); a Run's end waits for no probe (3.8 condition 2). */
const deliverySends = (book: Book, run: Run) =>
	runSends(book, run).filter(delivers);
const interactionOf = (book: Book, interactionId: string) =>
	book.interactions.find((item) => item.interactionId === interactionId);
/** 3.10: one of the interaction's answer deliveries may still act. */
const delivering = (book: Book, interaction: Interaction) =>
	interaction.deliveries.some((index) => {
		const send = book.sends[index];
		return send?.txs.some((tx) => mayStillAct(book, send, tx)) === true;
	});
const activeInputRun = (book: Book) =>
	book.runs.find((run) => run.phase !== "Ended" && run.origin === "input");
const activeWakeRun = (book: Book) =>
	book.runs.find((run) => run.phase !== "Ended" && run.origin === "wake");
/** The Run the view and a commit read: the input Run, else the wake Run (8.3). */
const activeRun = (book: Book) => activeInputRun(book) ?? activeWakeRun(book);
const sameKey = (a: TaskKey, b: TaskKey) =>
	a.taskId === b.taskId && a.runId === b.runId;
/** The runs not yet ended that a Stop names, in its order. */
const askedRuns = (
	taskRuns: readonly LedgerTaskRun[],
	named: "all" | readonly TaskKey[],
) => {
	const live = taskRuns.filter((run) => run.state !== "ended");
	return named === "all"
		? live.filter((run) => run.backgrounded)
		: named.flatMap((key) => live.filter((run) => sameKey(run.key, key)));
};
/**
 * 8.4 (2862-2864): the keys a Stop tasks issues, or why it issues none. "all" means the background
 * runs, so it needs them all named: unknown or none issues nothing. While the ledger names only some
 * (hyx7k.14), a person can still stop one of those, and one in the foreground. What is stopping
 * already is asked nothing more, so there may be no keys. The browser handler refuses by this same
 * reading.
 */
export function stopTaskKeys(
	{ tasks, taskRuns = [] }: Pick<LedgerView, "tasks" | "taskRuns">,
	named: "all" | readonly TaskKey[],
): readonly TaskKey[] | "unknown" | "none" | "not_live" {
	if (named === "all" && tasks.tag === "unknown") return "unknown";
	const asked = askedRuns(taskRuns, named);
	const unlisted = tasks.tag === "unknown" && tasks.tasks === undefined;
	if (asked.length === 0) {
		if (unlisted) return "unknown";
		return tasks.tag === "none" ? "none" : "not_live";
	}
	const keys = asked.flatMap((run) => (run.state === "open" ? [run.key] : []));
	return unlisted && keys.length > 0 ? "unknown" : keys;
}
/**
 * 8.4 (2870-2899): the snapshot entry a destructive step the browser sends itself (a delete) must
 * confirm, or undefined when it may go: tasks none, or `confirmed` is the latest snapshot. The
 * gate's own reads (taskView, confirm_escalation's match); the handler refuses by this reading.
 */
export function closeConfirm(
	state: SessionLedgerState,
	confirmed: number | undefined,
): number | undefined {
	const book = bookOf(state);
	return taskView(book).tag === "none" || confirmed === book.snapshotEntry
		? undefined
		: book.snapshotEntry;
}
/**
 * 8.4 (2875-2899, "the gate stores its step"): main's end_session row the gate holds, by its
 * commandId, and whether the ledger has issued a row. Main holds the row until it is issued (gap:
 * 2903 has the ledger neither hold nor escalate main's end_session; the user chose the gate).
 */
export function endSessionStep(
	state: SessionLedgerState,
	commandId: string,
): "held" | "issued" | "none" {
	const book = bookOf(state);
	if (
		book.confirm?.step === "end_session" &&
		book.confirm.commandId === commandId
	)
		return "held";
	return book.sends.some((send) => send.commandId === commandId)
		? "issued"
		: "none";
}
// ---------------------------------------------------------------------------------------------
// Task Runs (8.3, conduit-test-hyx7k.4): each provider task run, by task id and run id, owned by
// the runner that started it. Of a runner's list the ledger keeps the runs it carries, that one came
// (`tasks`), and whether it has an entry the ledger cannot name (`unnamed`, hyx7k.14).

/**
 * 8.3: an off-list run's grace before it ends lost, from when the daemon received what started it:
 * a list can wait at its runner for longer than the grace while the daemon is away.
 */
const offListMs = 60_000;
const offListCheck = (book: Book, receivedAt: number) => ({
	at: receivedAt + offListMs,
	opened: book.entry,
});
const heldRun = (book: Book, key: TaskKey) =>
	book.taskRuns.find((run) => sameKey(run.key, key));
/**
 * Whether one run of a task opened before another. Claude's run ids sort, by plain string compare,
 * in that order. Codex's carry none (hyx7k.12), so it is the order the ledger opened them in, and a
 * run it does not hold yet is after all it does.
 */
const openedBefore = (book: Book, a: TaskKey, b: TaskKey) => {
	if (nativePolicies[book.provider].capabilities.orderedTaskRunIds)
		return (a.runId ?? "") < (b.runId ?? "");
	const first = book.taskRuns.find(
		({ key }) => sameKey(key, a) || sameKey(key, b),
	);
	return first !== undefined && sameKey(first.key, a) && !sameKey(a, b);
};
const latestOf = (book: Book, runs: readonly TaskRun[]) =>
	runs.reduce<TaskRun | undefined>(
		(latest, run) =>
			latest === undefined || openedBefore(book, latest.key, run.key)
				? run
				: latest,
		undefined,
	);
/** A frame naming a run before one the ledger holds for its task is late. */
const late = (book: Book, key: TaskKey) =>
	book.taskRuns.some(
		(run) => run.key.taskId === key.taskId && openedBefore(book, key, run.key),
	);
/** A run as the task the view, the confirm gate and lost work show. */
const runTask = (run: TaskRun): Task =>
	ledgerTask({
		key: run.key,
		taskType: run.taskType,
		...(run.subagentType === undefined
			? {}
			: { subagentType: run.subagentType }),
		description: run.description,
		ambient: run.ambient,
	});
/**
 * 8.2 (CONTRACT.md 2780-2782): a work task with a live linked server and no declared awaited covering
 * it is serving; derived here so it falls back the moment server_gone lands.
 */
function liveTask(book: Book, run: TaskRun): Task {
	const task = runTask(run);
	const own = [...book.servers.values()].filter(
		(server) => server.taskKey && sameKey(server.taskKey, task.key),
	);
	return task.class === "work" &&
		own.length > 0 &&
		own.every((server) => server.role !== "awaited")
		? { ...task, class: "serving" }
		: task;
}
/** 8.4: a runner's background runs that have not ended, paused ones included. */
const backgroundRuns = (book: Book, runnerId: string | null) =>
	book.taskRuns.filter(
		(run) =>
			run.runnerId === runnerId && run.state !== "Ended" && run.backgrounded,
	);
/** 8.4 (hyx7k.14): what a confirm answers for of those runs. A change is a new snapshot to confirm. */
const confirmable = (book: Book, runnerId: string) =>
	JSON.stringify(
		backgroundRuns(book, runnerId).map((run) => [
			runTask(run),
			run.pausedAt !== undefined,
		]),
	);
/** F9: a runner's tasks are Known, so its runs' off-list alarms may run. */
const listKnown = (book: Book, runnerId: string) => {
	const runner = book.runners.get(runnerId);
	return runner?.retired === false && runner.tasks === "Known";
};
/** A runner's runs that have not ended. */
const runnerRuns = (book: Book, runnerId: string) =>
	book.taskRuns.filter(
		(run) => run.runnerId === runnerId && run.state !== "Ended",
	);
/** 8.3: the run a frame names: its run id's, or with none its runner's latest run of the task. */
const namedRun = (book: Book, runnerId: string, key: TaskKey) =>
	key.runId !== undefined
		? heldRun(book, key)
		: latestOf(
				book,
				book.taskRuns.filter(
					(run) => run.runnerId === runnerId && run.key.taskId === key.taskId,
				),
			);
/**
 * 8.3: a task has one live run, so a later one overtakes the earlier one that has not ended.
 * One known only by its end from another runner or a retired one changes nothing else (LI7).
 */
function addRun(
	book: Book,
	now: number,
	runnerId: string,
	key: TaskKey,
	overtakes = true,
): TaskRun {
	const run: TaskRun = {
		key,
		runnerId,
		taskType: "",
		description: "",
		ambient: false,
		backgrounded: false,
		openedAt: now,
		seq: book.seq,
		state: "Open",
	};
	for (const earlier of book.taskRuns)
		if (
			overtakes &&
			earlier.state !== "Ended" &&
			earlier.key.taskId === key.taskId &&
			openedBefore(book, earlier.key, key)
		)
			loseRun(earlier, "off list", now);
	book.taskRuns.push(run);
	return run;
}
/** The pause clock: a pause in progress joins the paused time before it. */
function foldPause(run: TaskRun, now: number): void {
	if (run.pausedAt !== undefined)
		run.pausedMs = (run.pausedMs ?? 0) + now - run.pausedAt;
	run.pausedAt = undefined;
}
/**
 * The ledger ends a run lost, with its reason (F6); a real outcome may still replace that. One a
 * person had stopped was stopped, whatever ends it, unless its Stop went unconfirmed (hyx7k.7).
 */
function loseRun(
	run: TaskRun,
	reason: TaskRunReason,
	now: number,
	stopped = run.state === "Stopping",
): void {
	foldPause(run, now);
	run.state = "Ended";
	run.outcome = stopped ? "stopped" : "lost";
	run.reason = reason;
	run.checking = undefined;
	run.stopBy = undefined;
}
/** 8.3 (hyx7k.15): a foreground run ends with what waited for it: stopped if by a Stop, else lost. */
const endWithWaiter = (run: TaskRun, stopped: boolean, now: number) =>
	loseRun(run, "Run ended", now, stopped || run.state === "Stopping");
/**
 * 8.3 (hyx7k.8): the provider process is gone, and ends every run its runner still has open: lost if
 * nobody asked it to go, stopped if Conduit did. `label` is the query it served last.
 */
function endProcessRuns(
	book: Book,
	label: Label,
	cause: ProcessEndCause,
	now: number,
): boolean {
	const { runnerId } = splitLabel(label);
	const over = runnerRuns(book, runnerId);
	const unasked = cause === "process ended";
	for (const run of over) {
		const stopped = !unasked || run.state === "Stopping";
		if (!stopped && !run.ambient)
			run.note = { work: liveTask(book, run).class === "work" };
		loseRun(run, cause, now, stopped);
		run.lostOn = label;
	}
	const cut = unasked
		? noteStarts(book).filter((tx) => tx.runnerId === runnerId && !tx.died)
		: [];
	for (const tx of cut) tx.died = true;
	return over.length + cut.length > 0;
}
/** 8.4 (hyx7k.9): the tries of a Run's own start, with which its Restart Note went. */
const startTries = (book: Book, run: Run) =>
	deliverySends(book, run).flatMap((send) =>
		send.effect.kind === "start" ? send.txs : [],
	);
/** Those of the open Runs taking a note. */
const noteStarts = (book: Book) =>
	book.runs.flatMap((run) =>
		run.phase === "Ended" || run.noteInputId === undefined
			? []
			: startTries(book, run),
	);
/**
 * 8.4: what the Restart Note holds of a run: nothing once a late real outcome says what became of
 * it, or once the Run that took it last told the agent, by what its tries say now. `runId`: the
 * open Run taking it.
 */
function restartNote(book: Book, run: TaskRun): LedgerTaskRun["restartNote"] {
	if (run.outcome !== "lost" || run.note === undefined) return undefined;
	const { work } = run.note;
	const taker = findRun(book, run.note.runId);
	if (taker === undefined) return { work };
	if (taker.phase !== "Ended") return { work, runId: taker.runId };
	const told = startTries(book, taker).some((tx) => handedOver(tx) && !tx.died);
	return told ? undefined : { work };
}
const pendingRuns = (book: Book) =>
	book.taskRuns.filter((run) => {
		const note = restartNote(book, run);
		return note !== undefined && note.runId === undefined;
	});
/** 8.4: a Run whose request names a note takes every run still in it. */
function takeNote(
	book: Book,
	{
		runId,
		noteInputId,
	}: { readonly runId: string; readonly noteInputId?: string | undefined },
): void {
	if (noteInputId === undefined) return;
	for (const { note } of pendingRuns(book)) if (note) note.runId = runId;
}
/** hyx7k.9: with the session goes what its agent was owed of the runs opened before `before`. */
function dropNote(book: Book, before: number): boolean {
	const owed = book.taskRuns.filter(
		(run) => run.note && (run.seq ?? 0) <= before,
	);
	for (const run of owed) run.note = undefined;
	return owed.length > 0;
}
/** The foreground runs that the main thread, or that their parent, waits for. */
const awaitedRuns = (book: Book, by: NonNullable<TaskRun["awaitedBy"]>) =>
	book.taskRuns.filter(
		(run) => run.state !== "Ended" && !run.backgrounded && run.awaitedBy === by,
	);
/** The main thread waits on nothing: it ends what it waited for, whichever query launched it. */
function endAwaited(
	book: Book,
	runnerId: string,
	interrupted: boolean,
	now: number,
): boolean {
	const over = awaitedRuns(book, "main").filter(
		(run) => run.runnerId === runnerId,
	);
	for (const run of over) endWithWaiter(run, interrupted, now);
	return over.length > 0;
}
/**
 * The ended run that waited for this one. A resumed task's run names its first run's parent, which
 * may not be what resumed it, so it waits for its own end.
 */
function endedParent(book: Book, run: TaskRun): TaskRun | undefined {
	const parent = run.parent && heldRun(book, run.parent);
	const resumed = book.taskRuns.some(
		({ key }) =>
			key.taskId === run.key.taskId && openedBefore(book, key, run.key),
	);
	return resumed || parent?.state !== "Ended" ? undefined : parent;
}
/** Ends each run whose parent waited for it and has ended, to a fixpoint: ends reach down. */
function endOrphans(book: Book, now: number): void {
	for (let moved = true; moved; ) {
		moved = false;
		for (const run of awaitedRuns(book, "parent")) {
			const parent = endedParent(book, run);
			if (parent === undefined) continue;
			endWithWaiter(run, parent.outcome === "stopped", now);
			moved = true;
		}
	}
}

/**
 * 8.4: the current runner's background runs that have not ended; a pending address has none. They
 * are unknown until it lists or confirms them, and while its list has an entry the ledger cannot
 * name, whose own runs still show (hyx7k.14).
 */
function taskView(book: Book): TasksView {
	const runner = currentRunner(book);
	if (
		runner === undefined ||
		runner.retired ||
		!nativePolicies[book.provider].capabilities.backgroundTasks
	)
		return { tag: "none" };
	if (runner.tasks === "Unknown")
		return { tag: "unknown", label: runner.latest };
	const tasks = backgroundRuns(book, book.current).map((run) =>
		liveTask(book, run),
	);
	if (runner.unnamed) return { tag: "unknown", label: runner.latest, tasks };
	return tasks.length === 0
		? { tag: "none" }
		: { tag: "live", label: runner.latest, tasks };
}
/**
 * L5: whether a label may have lost work the ledger cannot name is decided once, when its scope
 * first ends: its tasks were unknown, or its list had an entry nobody can name (hyx7k.14).
 */
function decideLostWork(book: Book, runner: LiveRunner): void {
	const label = runner.latest;
	if (book.lostDecided.has(label)) return;
	book.lostDecided.add(label);
	if (
		(runner.tasks === "Unknown" || runner.unnamed) &&
		nativePolicies[book.provider].capabilities.backgroundTasks
	)
		book.lostWork.push({ label, tag: "unknown" });
}
/**
 * L5 (hyx7k.14, hyx7k.8): the marked labels, then the background runs that ended lost with their
 * process, by the query it served last. A marked label names no run: it may have lost more than it
 * can name. An earlier build recorded no query, and its runner's last one serves.
 */
function lostWork(book: Book): LostWork[] {
	const known = new Map<Label, Task[]>();
	for (const run of book.taskRuns) {
		const label = run.lostOn ?? book.runners.get(run.runnerId)?.latest;
		if (
			run.backgrounded &&
			run.outcome === "lost" &&
			run.reason === "process ended" &&
			label != null &&
			!book.lostWork.some((lost) => lost.label === label)
		)
			known.set(label, [...(known.get(label) ?? []), runTask(run)]);
	}
	return [
		...book.lostWork,
		...[...known].map(([label, tasks]) => ({
			label,
			tag: "known" as const,
			tasks,
		})),
	];
}
/** A label's Runs: each with a transmission on it, or woken on it (8.3). */
const labelRuns = (book: Book, label: Label) =>
	book.runs.filter(
		(run) =>
			run.wakeLabels.includes(label) ||
			book.sends.some(
				(send) =>
					send.runId === run.runId && send.txs.some((tx) => tx.label === label),
			),
	);
const currentRunner = (book: Book) =>
	book.current === null ? undefined : book.runners.get(book.current);
const currentLabel = (book: Book): Label | null =>
	book.current === null
		? null
		: (book.runners.get(book.current)?.latest ?? null);
/** 3.8 condition 2's work: no probe, answer or end_session, nor a runner provider's interrupt (D59, 3.10). */
const runWork = (book: Book, run: Run) =>
	runSends(book, run).filter(
		(send) =>
			send.effect.kind !== "probe" &&
			send.effect.kind !== "deliver_answer" &&
			send.effect.kind !== "end_session" &&
			(send.effect.kind !== "interrupt" || rules(book).fences(send.effect)),
	);
/** A claim's own transmission, minted at its run.requested and not yet sent (2.1 rows 202, 212). */
const claimOf = (tx: Tx, claim: string | undefined) =>
	claim !== undefined &&
	tx.token === claim &&
	tx.transport.tag === "Issued" &&
	tx.consumption.tag === "None";
/** L6: label work, the fence members that may still act; a claim's own transmission aside. */
const labelWorkOutstanding = (book: Book, claim?: string) =>
	book.wakes.some((wake) => wake.ended === undefined) ||
	book.sends.some(
		(send) =>
			rules(book).fences(send.effect) &&
			send.txs.some((tx) => !claimOf(tx, claim) && mayStillAct(book, send, tx)),
	);

// ---------------------------------------------------------------------------------------------
// read (3.2): every summary reconcile and the view act on.

const sendValue = (send: Send): Value => {
	const values = send.txs.map(sealedValue);
	return values.includes("reached")
		? "reached"
		: values.includes("possibly")
			? "possibly"
			: "never";
};
const sendUnconsumed = (send: Send): boolean =>
	sendValue(send) === "possibly" &&
	send.txs
		.filter((tx) => sealedValue(tx) === "possibly")
		.every((tx) => tx.sealed?.unconsumed ?? unconsumed(tx));

/** 3.6 D50: Launched with every start and steer never handed over, and no execution evidence. */
function notYetDelivered(book: Book, run: Run): boolean {
	return (
		run.phase === "Queued" ||
		(!run.exec.evidence &&
			deliverySends(book, run).every((send) => sendValue(send) === "never"))
	);
}

/**
 * 3.6 retry pending: from a retrying outcome until its next transmission, an acceptance, Stop or
 * the end. A Stop, Run now or end commit asks the Run, which withdraws every retry of its sends.
 */
function retryPending(book: Book, run: Run, send: Send): boolean {
	const latest = send.txs.at(-1);
	if (
		run.asked ||
		send.exhausted ||
		latest?.sealed === undefined ||
		(latest.ended !== undefined && latest.ended !== "evidence") ||
		// 3.6 (CONTRACT.md 699-701): coverage withdraws a retry, though evidence ended the work first.
		latest.covered !== undefined ||
		latest.mainEnded ||
		latest.resumeRejected ||
		latest.stopOwn ||
		send.txs.some((tx) => tx.consumption.tag === "Accepted") ||
		notYetDelivered(book, run)
	)
		return false;
	return (
		latest.notSent ||
		latest.unheld ||
		latest.released ||
		(latest.declined && isStart(send)) ||
		latest.absent ||
		(latest.retryable && latest.consumption.tag === "None")
	);
}

/** 3.8 outcome fold (5C, 10A): failure beats success, specific beats generic, completion beats an interrupt. */
function fold(
	items: readonly FoldItem[],
	asked: boolean,
): Pick<RunEnded, "outcome" | "reason"> {
	const failure = items
		.filter((item) => item.outcome === "error")
		.sort(
			(a, b) =>
				Number(a.code === undefined) - Number(b.code === undefined) ||
				a.seq - b.seq ||
				(a.code ?? "").localeCompare(b.code ?? ""),
		)[0];
	if (failure !== undefined)
		return {
			outcome: "error",
			reason: {
				tag: "provider_error",
				code: failure.code ?? "provider_error",
				retryable: failure.retryable,
			},
		};
	if (items.some((item) => item.outcome === "completed"))
		return { outcome: "completed", reason: { tag: "completed" } };
	// 3.8 condition 1: an asked Run keeps the interrupt fallback.
	return asked || items.some((item) => item.outcome === "interrupted")
		? { outcome: "interrupted", reason: { tag: "interrupted", forced: false } }
		: { outcome: "completed", reason: { tag: "completed" } };
}

/** 3.8 condition 2: a send with no transmission is sealed once its Run was asked (3.6). */
function nothingMayAct(book: Book, run: Run): boolean {
	const exec = run.exec;
	return (
		deliverySends(book, run).every((send) => {
			const latest = send.txs.at(-1);
			return latest === undefined ? run.asked : latest.sealed !== undefined;
		}) &&
		runWork(book, run).every(
			(send) =>
				!send.txs.some((tx) => !tx.mainEnded && mayStillAct(book, send, tx)) &&
				!retryPending(book, run, send),
		) &&
		!(exec.evidence && !exec.endEvidence && exec.endedBy === undefined)
	);
}

/** What 3.6 and 3.8 read of one Run not Ended. */
interface RunSummary {
	readonly runId: string;
	readonly queued: boolean;
	/** A Stop, Run now or end commit asked it (3.6). */
	readonly asked: boolean;
	/** Reason 2.1: asked, or a start cancelled before it started (9). */
	readonly interrupted: boolean;
	/** L6: its work's end was forced by the ledger stop deadline's alarm. */
	readonly forced: boolean;
	/** Condition 1: Run-end evidence recorded with authority. */
	readonly endEvidence: boolean;
	/** AMENDMENT-2026-11-16 E1 (replaces 3.8 GAP 5): no result and main's run still open; a mainEnded start is no condition 2 member. */
	readonly awaiting: boolean;
	/** Main appended its terminal for each of its runs. */
	readonly mainEnded: boolean;
	/** Condition 2. */
	readonly nothingMayAct: boolean;
	readonly notYetDelivered: boolean;
	/** Reason 2.2's first specific permanent code (10A). */
	readonly refusal?: string | undefined;
	/** Reason 2.2: each send is never handed over or unconsumed. */
	readonly refused: boolean;
	/** Reason 2.3: the covering cause, session ended before process lost. */
	readonly covered?: "process_lost" | "session_ended" | undefined;
	readonly fold: Pick<RunEnded, "outcome" | "reason">;
	/** 8.3: a wake Run ends only with its latest label's wake execution, by that end. */
	readonly wake?:
		| { readonly ended?: Pick<RunEnded, "outcome" | "reason"> | undefined }
		| undefined;
}

/** 8.3: a wake Run's end, read from its latest label's wake execution. */
function wakeEnd(
	book: Book,
	run: Run,
): Pick<RunEnded, "outcome" | "reason"> | undefined {
	const latest = run.wakeLabels.at(-1);
	const wake = book.wakes
		.filter((item) => item.label === latest && item.runId === run.runId)
		.at(-1);
	if (wake?.older) return undefined;
	switch (wake?.ended) {
		case undefined:
			return undefined;
		case "process_lost":
		case "session_ended":
			return { outcome: "error", reason: { tag: wake.ended } };
		case "forced":
			return {
				outcome: "interrupted",
				reason: { tag: "interrupted", forced: true },
			};
		default:
			// D59, 3.8 reason 2.1: a wake ended with no result after a Stop reads interrupted.
			return fold(wake?.outcome === undefined ? [] : [wake.outcome], run.asked);
	}
}

function summarize(book: Book, run: Run): RunSummary {
	const sends = deliverySends(book, run);
	const exec = run.exec;
	const mains = [...book.mainRuns.values()].filter(
		(main) => main.runId === run.runId,
	);
	const awaiting =
		!exec.result && mains.length > 0 && mains.every((main) => main.open);
	const txs = sends.flatMap((send) => send.txs);
	const covers = txs
		.filter((tx) => sealedValue(tx) !== "never")
		.map((tx) => tx.covered);
	const covered =
		covers.includes("session_ended") || exec.endedBy === "session_ended"
			? "session_ended"
			: covers.includes("process_lost") || exec.endedBy === "process_lost"
				? "process_lost"
				: undefined;
	return {
		runId: run.runId,
		queued: run.phase === "Queued",
		asked: run.asked,
		interrupted:
			run.asked ||
			txs.some(
				(tx) =>
					tx.consumption.tag === "NotConsumed" &&
					tx.consumption.why === "cancelled",
			),
		forced: runWork(book, run).some((send) =>
			send.txs.some((tx) => tx.ended === "forced"),
		),
		endEvidence: exec.endEvidence,
		awaiting,
		mainEnded: mains.length > 0 && mains.every((main) => !main.open),
		nothingMayAct: nothingMayAct(book, run),
		notYetDelivered: notYetDelivered(book, run),
		// 4.3: the cap's refusal, else the first specific permanent code.
		refusal: sends.some((send) => send.exhausted)
			? "provider_send_attempts_exhausted"
			: txs
					.filter((tx) => tx.permanent !== undefined && !tx.resumeRejected)
					.sort((a, b) => a.seq - b.seq)[0]?.permanent,
		refused: sends.every(
			(send) => sendValue(send) === "never" || sendUnconsumed(send),
		),
		covered,
		// 3.8 5C: delivery_unknown with no later proof is a failure coded delivery_indeterminate.
		fold: fold(
			[
				...exec.fold,
				...txs
					.filter(
						(tx) =>
							tx.transport.tag === "Unknown" &&
							consumptionRank[tx.consumption.tag] < 2 &&
							!tx.resulted,
					)
					.map(
						(tx): FoldItem => ({
							seq: tx.seq,
							outcome: "error",
							code: "delivery_indeterminate",
							retryable: false,
						}),
					),
			],
			run.asked,
		),
		...(run.origin === "wake" ? { wake: { ended: wakeEnd(book, run) } } : {}),
	};
}

interface Due {
	readonly at: number;
	readonly opened: number;
	readonly fire: (fact: Fact, step: Step, reading?: SilenceReading) => void;
}

/** L6: a stop item is open while its transmission may still act. */
function stopItemOpen(book: Book, item: StopItem): boolean {
	if ("wake" in item) return book.wakes[item.wake]?.ended === undefined;
	const send = book.sends[item.send];
	const tx = send?.txs[item.tx];
	return send !== undefined && tx !== undefined && mayStillAct(book, send, tx);
}
/** 8.5: what covers a native command, its send's session_ended or process_lost, if anything. */
function coveringCause(book: Book, command: NativeCommandRec) {
	const covers = (book.sends[command.send]?.txs ?? []).map((tx) => tx.ended);
	return covers.includes("session_ended")
		? "session_ended"
		: covers.includes("process_lost")
			? "process_lost"
			: undefined;
}

const stopOpen = (book: Book) =>
	book.stop?.items.some((item) => stopItemOpen(book, item)) ?? false;

/** D64: only a Starting or Running Run that waits on no user is silent. */
function silenceDue(book: Book, run: Run, waiting: boolean): Due[] {
	const silence = run.exec.silence;
	if (
		run.phase !== "Launched" ||
		run.exec.settle !== undefined ||
		silence === undefined ||
		waiting
	)
		return [];
	return [
		{
			at: silence.at,
			opened: silence.opened,
			fire: (fact, step, reading) =>
				fireSilence(book, run, silence, fact, step, reading),
		},
	];
}

/** D64: each silence a reading can notice, by its due: the model's only while no tool is open, else each tool's. */
function silenceDues(
	runId: string,
	floor: number,
	reading: SilenceReading | undefined,
	policy: NonNullable<DecideContext["policy"]["silence"]>,
): { readonly at: number; readonly silence: Silence }[] {
	const tools = reading?.tools ?? [];
	if (tools.length === 0)
		return [
			{
				at: Math.max(reading?.lastActivityAt ?? floor, floor) + policy.modelMs,
				silence: { runId, subject: "model" },
			},
		];
	return tools.map((tool) => ({
		at: Math.max(tool.quietSince, floor) + policy.toolMs,
		silence: { runId, subject: "tool", tool },
	}));
}

/** D64: a silence alarm notices each due that fell since its last check, then re-arms. */
function fireSilence(
	book: Book,
	run: Run,
	silence: NonNullable<Exec["silence"]>,
	fact: Fact,
	step: Step,
	reading: SilenceReading | undefined,
): void {
	const policy = fact.policy.silence;
	const now = fact.now;
	if (policy === undefined) {
		run.exec.silence = undefined;
		return;
	}
	// A fire past its tolerance follows a sleep: it posts nothing and counts afresh.
	if (now > silence.at + policy.lateMs) {
		run.exec.silence = silenceFrom(book, fact, {
			notices: silence.notices,
		}).silence;
		return;
	}
	const dues = silenceDues(run.runId, silence.floor, reading, policy);
	const notices = noticeDues(dues, silence, now, step);
	// The earliest due still ahead, checked at least every modelMs; none ahead is the dormant cadence.
	const ahead = Math.min(...dues.map(({ at }) => at).filter((at) => at > now));
	run.exec.silence = {
		floor: silence.floor,
		checkedAt: now,
		at:
			ahead === Number.POSITIVE_INFINITY
				? now + policy.dormantMs
				: Math.min(ahead, now + policy.modelMs),
		opened: book.entry,
		...(notices === undefined ? {} : { notices }),
	};
}

type Notices = NonNullable<Exec["silence"]>["notices"];
type Notice = NonNullable<Notices>[number];
type Activity = Extract<LedgerCommand, { readonly verb: "activity" }>;

/** D64: the notice a silence posts; its id is the arm's row for it (writeTranscriptNotice). */
const noticeOf = (silence: Silence, id: string): Notice =>
	silence.subject === "model"
		? { subject: "model", id }
		: {
				subject: "tool",
				id,
				toolId: silence.tool.toolId,
				...(silence.tool.subagent === undefined
					? {}
					: { subagent: silence.tool.subagent }),
			};

/** D64: notices of one subject, the model or one tool, show at most one at a time. */
const sameSubject = (a: Notice, b: Notice) =>
	a.subject === "model"
		? b.subject === "model"
		: b.subject === "tool" && a.toolId === b.toolId;

/**
 * D64 (5dwwx.32.3): any activity withdraws a model notice. A tool notice goes on its own tool's
 * end or progress; a Task's own progress is only a ping, so its subagent's progress stands in.
 */
const withdraws = (notice: Notice, activity: Activity) =>
	notice.subject === "model" ||
	(notice.subagent !== undefined && activity.subagent === notice.subagent) ||
	(activity.tool?.id === notice.toolId &&
		(activity.tool.ended || notice.subagent === undefined));

/** D64: notices each due since the last check; a new notice withdraws the outstanding one of its subject. */
function noticeDues(
	dues: readonly { readonly at: number; readonly silence: Silence }[],
	silence: NonNullable<Exec["silence"]>,
	now: number,
	step: Step,
): Notices {
	let notices = silence.notices ?? [];
	for (const due of dues) {
		if (due.at <= silence.checkedAt || due.at > now) continue;
		const notice = noticeOf(
			due.silence,
			`silence-${step.sequence}-${step.silences.length}`,
		);
		step.silences.push(due.silence);
		for (const shown of notices)
			if (sameSubject(shown, notice)) step.withdrawn.push(shown.id);
		notices = [
			...notices.filter((shown) => !sameSubject(shown, notice)),
			notice,
		];
	}
	return notices.length > 0 ? notices : undefined;
}

/** D64: activity withdraws the outstanding notices of a Launched Run it reaches; a Run's end withdraws none. */
function withdrawNotices(book: Book, step: Step, activity: Activity): Outcome {
	let withdrew = false;
	for (const run of book.runs) {
		const silence = run.exec.silence;
		if (run.phase !== "Launched" || !silence?.notices) continue;
		const kept = silence.notices.filter(
			(notice) => !withdraws(notice, activity),
		);
		if (kept.length === silence.notices.length) continue;
		for (const notice of silence.notices)
			if (withdraws(notice, activity)) step.withdrawn.push(notice.id);
		const { notices: _, ...rest } = silence;
		run.exec.silence = kept.length > 0 ? { ...rest, notices: kept } : rest;
		withdrew = true;
	}
	return withdrew ? changed : noop("no notice of this activity outstanding");
}

/** 3.7: every open deadline with its firing, in deadline then opening order. */
/**
 * 3.10 (AMENDMENT-2026-12-18-PERMISSION-TIMEOUT): a permission nobody answered is answered reject
 * at its timeout, as main's answer would be; any answer closes the deadline.
 */
function permissionTimeouts(book: Book): Due[] {
	return book.interactions.flatMap((interaction) =>
		interaction.kind !== "permission" ||
		interaction.timeout === null ||
		interaction.resolved ||
		interaction.deliveries.length > 0
			? []
			: [
					{
						...interaction.timeout,
						fire: () =>
							deliverAnswer(
								book,
								interaction,
								"reject",
								permissionTimeoutCommandId(interaction.interactionId),
							),
					},
				],
	);
}

function deadlines(book: Book): Due[] {
	const due: Due[] = [];
	const stop = book.stop;
	if (stop !== undefined && stopOpen(book))
		due.push({
			at: stop.at,
			opened: stop.opened,
			fire: () => {
				// L6: the alarm forces only work no observer ended, and kills nothing.
				for (const item of stop.items) {
					if (!stopItemOpen(book, item)) continue;
					const forced =
						"wake" in item
							? book.wakes[item.wake]
							: book.sends[item.send]?.txs[item.tx];
					if (forced !== undefined) forced.ended = "forced";
				}
				book.stop = undefined;
			},
		});
	const waiting = awaitingUser(book);
	for (const run of book.runs) {
		const settle = run.exec.settle;
		if (run.phase !== "Ended" && settle !== undefined)
			due.push({
				...settle,
				fire: (fact, step) => {
					// 3.7: Settling's expiry probes native_session; the view then reads Running (3.6).
					run.exec.settle = undefined;
					probe(book, fact, step, run.runId, { tag: "native_session" });
				},
			});
		due.push(...silenceDue(book, run, waiting));
	}
	for (const send of book.sends) {
		const pending = send.probe;
		// Gap (CONTRACT.md 1876, "probes follow 3.7"): a probe's retries do not stop when its Run
		// ends; it goes on to its cap or its answer, as the oracle does.
		if (pending?.deadline !== undefined && !pending.done)
			due.push({
				...pending.deadline,
				fire: (fact, step) => reprobe(book, fact, step, send, pending),
			});
		if (!delivers(send)) continue;
		for (const tx of send.txs) {
			const recovery = tx.recovery;
			if (recovery !== undefined)
				due.push({
					...recovery,
					fire: (fact, step) => {
						tx.recovery = undefined;
						const run = findRun(book, send.runId);
						// 3.7, D20: it probes only an input nothing answered since and whose work goes on.
						if (
							consumptionRank[tx.consumption.tag] >= 1 ||
							tx.ended !== undefined ||
							run === undefined
						)
							return;
						probe(
							book,
							fact,
							step,
							run.runId,
							{ tag: "input", inputId: send.effect.inputId },
							{ send: book.sends.indexOf(send), tx: send.txs.indexOf(tx) },
						);
					},
				});
		}
	}
	// 8.5 (CONTRACT.md 2795-2796): only a waiting command carries a deadline, never a covered one;
	// it drives only its view.
	for (const command of book.nativeCommands)
		if (
			command.deadline !== undefined &&
			coveringCause(book, command) === undefined
		)
			due.push({
				...command.deadline,
				fire: () => {
					command.deadline = undefined;
					command.state = "Unconfirmed";
				},
			});
	due.push(...permissionTimeouts(book));
	due.push(...offListAlarms(book));
	due.push(...stopAlarms(book));
	return due.sort((a, b) => a.at - b.at || a.opened - b.opened);
}

/**
 * 8.3 (hyx7k.4): an off-list run's alarm waits while its runner's list is Unknown (F9). A paused
 * run has none: Claude delists a task when it pauses.
 */
function offListAlarms(book: Book): (Due & { readonly runnerId: string })[] {
	return book.taskRuns.flatMap((run) =>
		run.state === "Open" &&
		run.checking !== undefined &&
		listKnown(book, run.runnerId)
			? [
					{
						...run.checking,
						runnerId: run.runnerId,
						fire: (fact, step) => endUnheard(book, fact, step, run, "off list"),
					},
				]
			: [],
	);
}

/** 8.4 (hyx7k.7): a person's Stop resolves by its deadline, whatever its runner's list says. */
const stopAlarms = (book: Book): Due[] =>
	book.taskRuns.flatMap((run) =>
		run.stopBy === undefined
			? []
			: [
					{
						...run.stopBy,
						fire: (fact, step) =>
							endUnheard(book, fact, step, run, "stop unconfirmed"),
					},
				],
	);

/** An alarm ends a run nothing was heard of, and its task's rows once no run of it is left. */
function endUnheard(
	book: Book,
	fact: Fact,
	step: Step,
	run: TaskRun,
	reason: "off list" | "stop unconfirmed",
): void {
	loseRun(run, reason, fact.now, false);
	book.snapshotEntry++;
	openRetireGate(book);
	const { taskId } = run.key;
	if (
		!step.delisted.includes(taskId) &&
		!book.taskRuns.some(
			(other) => other.key.taskId === taskId && other.state !== "Ended",
		)
	)
		step.delisted.push(taskId);
}

function read(book: Book) {
	return {
		runs: book.runs.flatMap((run) =>
			run.phase === "Ended" ? [] : [summarize(book, run)],
		),
		alarmAt: deadlines(book)[0]?.at,
		// 8.4: a gate whose tasks are neither live nor unknown releases.
		release: book.confirm !== undefined && taskView(book).tag === "none",
	};
}

// ---------------------------------------------------------------------------------------------
// reconcile (3.2): reads only `read`'s output and returns the next decision, or none.

function reconcile(situation: ReturnType<typeof read>): Entry | undefined {
	const end = (
		runId: string,
		ended: Pick<RunEnded, "outcome" | "reason">,
	): Entry => ({ kind: "end", runId, ...ended });
	const interrupted = (
		forced: boolean,
	): Pick<RunEnded, "outcome" | "reason"> => ({
		outcome: "interrupted",
		reason: { tag: "interrupted", forced },
	});
	for (const run of situation.runs) {
		// 3.6: a Run not yet launched ends interrupted at its commit.
		if (run.queued) {
			if (run.asked) return end(run.runId, interrupted(false));
			// D50 (CONTRACT.md 664-668, 680): main appends no terminal for an unlaunch, so its terminal
			// ends a Queued Run; an error is the permanent outcome that ends it refused (D48; 1820: a
			// held send refused at admission is released and failed in one commit). A reading (gap).
			if (run.mainEnded)
				return end(
					run.runId,
					run.fold.reason.tag === "provider_error"
						? {
								outcome: "error",
								reason: { tag: "refused", code: run.fold.reason.code },
							}
						: run.fold,
				);
			continue;
		}
		if (run.wake !== undefined) {
			if (run.wake.ended !== undefined) return end(run.runId, run.wake.ended);
			continue;
		}
		if (run.endEvidence && !run.awaiting) return end(run.runId, run.fold);
		if (!run.nothingMayAct) continue;
		// D48: a permanent outcome on an undelivered start ends it refused; else D50 unlaunches.
		if (run.notYetDelivered && !run.asked)
			return run.refusal === undefined
				? { kind: "unlaunch", runId: run.runId }
				: end(run.runId, {
						outcome: "error",
						reason: { tag: "refused", code: run.refusal },
					});
		if (run.interrupted) return end(run.runId, interrupted(run.forced));
		if (run.refusal !== undefined && run.refused)
			return end(run.runId, {
				outcome: "error",
				reason: { tag: "refused", code: run.refusal },
			});
		if (run.covered !== undefined) {
			const reason: EndReason =
				run.fold.reason.tag === "provider_error"
					? { tag: run.covered, code: run.fold.reason.code }
					: { tag: run.covered };
			return end(run.runId, { outcome: "error", reason });
		}
		if (!run.awaiting) return end(run.runId, run.fold);
	}
	// 8.4: after the Run decisions, as an ended Run drops its gate first (D43).
	return situation.release ? { kind: "release" } : undefined;
}

// ---------------------------------------------------------------------------------------------
// record (3.2): the only writer.

const newExec = (n: number): Exec => ({
	n,
	evidence: false,
	activity: false,
	result: false,
	afterResult: false,
	endEvidence: false,
	fold: [],
});

function transmit(
	book: Book,
	send: Send,
	token: SendToken | undefined,
	runnerId: string | null = send.runnerId,
	label: Label | null = send.label,
): Tx {
	const tx: Tx = {
		token,
		seq: book.seq++,
		label,
		runnerId,
		transport: { tag: "Issued" },
		consumption: { tag: "None" },
		unheld: token === undefined && send.held,
		// 3.4 (CONTRACT.md 449-455): a control's claims count per row, n from 1.
		n:
			token === undefined && !send.held
				? 1 + Math.max(0, ...send.txs.map((claim) => claim.n ?? 0))
				: undefined,
		notSent: false,
		released: false,
		resumeRejected: false,
		stopOwn: false,
		retryable: false,
		declined: false,
		absent: false,
		resulted: false,
		answers: [],
		accounted: false,
	};
	send.txs.push(tx);
	// L1 item 1, L2: a transmission to a retired address is covered at once.
	if (runnerId !== null && book.runners.get(runnerId)?.retired) {
		seal(tx);
		tx.covered ??= "process_lost";
		tx.ended ??= "process_lost";
	}
	// 3.4 (CONTRACT.md 538-541): a send issued before a session end transmits into the ended
	// native session, where nothing acts, so its later transmission is covered at once.
	if (send.seq < book.coveredBefore) {
		seal(tx);
		tx.covered ??= "session_ended";
		tx.ended ??= "session_ended";
	}
	if (token !== undefined)
		book.tokens.set(token, {
			send: book.sends.indexOf(send),
			tx: send.txs.length - 1,
		});
	return tx;
}

/** 3.4: fresh until a start since the last session end or rejected resume may have reached. */
const nextMode = (book: Book): "fresh" | "resume" =>
	book.sends.some(
		(send) =>
			isStart(send) &&
			send.seq > book.freshSince &&
			send.txs.some((tx) => value(tx) !== "never"),
	)
		? "resume"
		: "fresh";

/**
 * L2: a send's address at issue. Case 2: a send for a Run with an execution, on a runner-host
 * provider, goes to that execution's runner, pending while its start is; a wake Run's runner is
 * its latest turn_started label's. Case 3: every other send (every OpenCode send) goes to the
 * current process, or pending with none.
 */
function addressAt(
	book: Book,
	run: Run | undefined,
): Pick<Send, "runnerId" | "label" | "follows"> {
	if (
		run !== undefined &&
		run.phase !== "Queued" &&
		nativePolicies[book.provider].capabilities.runnerHost
	) {
		const wake = run.wakeLabels.at(-1);
		const start = runSends(book, run).find(
			(send) => isStart(send) && !send.dropped,
		);
		const runnerId =
			wake === undefined ? start?.runnerId : splitLabel(wake).runnerId;
		if (start !== undefined && runnerId === null)
			return { runnerId: null, label: null, follows: start.seq };
		if (runnerId !== undefined && runnerId !== null)
			return {
				runnerId,
				label: book.runners.get(runnerId)?.latest ?? null,
			};
	}
	return { runnerId: book.current, label: currentLabel(book) };
}

function issue<Effect extends SendEffect>(
	book: Book,
	effect: Effect,
	held: boolean,
): Send<Effect> {
	const run = findRun(book, "runId" in effect ? effect.runId : null);
	const send: Send<Effect> = {
		seq: book.seq++,
		effect,
		held,
		runId: run?.runId ?? null,
		exec: run?.exec.n ?? 0,
		...addressAt(book, run),
		dropped: false,
		txs: [],
		exhausted: false,
	};
	book.sends.push(send);
	// L1 item 1, L2: a held send addressed to a retired runner is covered at issue, never handed over.
	if (
		held &&
		send.runnerId !== null &&
		book.runners.get(send.runnerId)?.retired
	)
		transmit(book, send, undefined).sealed = {
			value: "never",
			unconsumed: false,
		};
	return send;
}

/**
 * 3.4: an effect main issues with no hold, under its Control's commandId; its first claim is open,
 * named only at its outcome, and may act until then (3.5).
 */
function issueControl(
	book: Book,
	effect: ControlEffect,
	commandId: string,
): Send {
	const send = issue(book, effect, false);
	send.commandId = commandId;
	transmit(book, send, undefined);
	return send;
}

/** A cancel_request or stop_task decide issues, Tokened from ctx.newId (3.12, 3.13). */
function issueTokened(
	book: Book,
	step: Step,
	effect: Extract<ControlEffect, { kind: "cancel_request" | "stop_task" }>,
): void {
	const send = issue(book, effect, false);
	const token = step.newId() as SendToken;
	transmit(book, send, token);
	step.effects.push({ tag: "Tokened", token, effect });
}

/** 3.7: probe transmission n's retry deadline is its issue plus max(probeMs, backoff(n)). */
const backoff = (n: number) => [1_000, 2_000, 4_000, 8_000][n - 1] ?? 30_000;

/** A probe transmission, Tokened from ctx.newId (3.12); past the cap of 5 it ends with no finding. */
function reprobe(
	book: Book,
	fact: Fact,
	step: Step,
	send: Send,
	pending: Probe,
): void {
	// 4.8 (CONTRACT.md 1873-1875): the cap counts every issued token but a not_sent one.
	const n = send.txs.filter((tx) => !tx.notSent).length + 1;
	if (n > 5) {
		pending.done = true;
		pending.exhausted = true;
		pending.deadline = undefined;
		return;
	}
	const token = step.newId() as SendToken;
	transmit(book, send, token);
	step.effects.push({ tag: "Tokened", token, effect: send.effect });
	pending.deadline = {
		at: fact.now + Math.max(fact.policy.probeMs, backoff(n)),
		opened: book.entry,
	};
}

/** 3.7, 3.12: a probe stores at issue what it covers and owns a deadline from its issue. */
function probe(
	book: Book,
	fact: Fact,
	step: Step,
	runId: string | null,
	target: Probe["target"],
	subject?: Probe["subject"],
): void {
	const send = issue(book, { kind: "probe", runId, target }, false);
	send.probe = { target, subject, done: false };
	reprobe(book, fact, step, send, send.probe);
}

/** AMENDMENT-2026-11-16 E4: one native_session probe at a time covers every mainEnded start or steer. */
const nativeSessionProbing = (book: Book): boolean =>
	book.sends.some(
		(send) => send.probe?.target.tag === "native_session" && !send.probe.done,
	);

/**
 * AMENDMENT-2026-11-16 E4: a native_session probe can cover only a member sent before it, once its
 * delivery is confirmed. A covered-by-none member, sent after the probe that was running or confirmed
 * after its idle, is owed a probe of its own when none is running; one that exhausted its cap after
 * the member was sent ends the owing.
 */
function oweNativeSessionProbe(book: Book, fact: Fact, step: Step): void {
	if (
		nativePolicies[book.provider].capabilities.runnerHost ||
		nativeSessionProbing(book)
	)
		return;
	const policy = rules(book);
	const owed = book.sends.find(
		(send) =>
			delivers(send) &&
			send.txs.some(
				(tx) =>
					tx.mainEnded &&
					tx.ended === undefined &&
					policy.idleCovers(
						send.effect,
						tx.resulted || consumptionRank[tx.consumption.tag] >= 2,
					) &&
					!book.sends.some(
						(other) =>
							other.probe?.target.tag === "native_session" &&
							other.probe.exhausted &&
							other.txs.some((sent) => sent.seq > tx.seq),
					),
			),
	);
	if (owed !== undefined)
		probe(book, fact, step, owed.runId, { tag: "native_session" });
}

/**
 * 9: OpenCode's query end ends its label's starts and steers, never an abort or cancel_request, which
 * act on the native session (CONTRACT.md 334-338, 3101-3106). AMENDMENT-2026-11-16 E3, E4: nor a start
 * or steer main's terminal left a fence member; it probes the native session for one unless a
 * native_session probe is outstanding.
 */
function queryEnded(book: Book, fact: Fact, step: Step, label: Label): boolean {
	let moved = false;
	let fenced: Send | undefined;
	for (const send of book.sends)
		if (delivers(send))
			for (const tx of send.txs)
				if (tx.label === label && tx.ended === undefined)
					if (tx.mainEnded) fenced = send;
					else {
						tx.ended = "evidence";
						moved = true;
					}
	if (fenced === undefined || nativeSessionProbing(book)) return moved;
	probe(book, fact, step, fenced.runId, { tag: "native_session" });
	return true;
}

function launch(book: Book, fact: Fact, run: Run): void {
	run.phase = "Launched";
	run.retryAt = undefined;
	run.exec = { ...newExec(run.exec.n + 1), ...silenceFrom(book, fact) };
}

/** D64: a silence deadline counting from now, keeping a re-armed one's checks and outstanding notices. */
function silenceFrom(
	book: Book,
	fact: Fact,
	kept: { readonly checkedAt?: number; readonly notices?: Notices } = {},
): Pick<Exec, "silence"> {
	const policy = fact.policy.silence;
	if (policy === undefined) return {};
	return {
		silence: {
			floor: fact.now,
			checkedAt: kept.checkedAt ?? fact.now,
			at: fact.now + policy.modelMs,
			opened: book.entry,
			...(kept.notices === undefined ? {} : { notices: kept.notices }),
		},
	};
}

/** D64: an answer restarts a Run's silence from now; the deadline was closed while it waited. */
function restartSilence(book: Book, fact: Fact, waited: boolean): void {
	if (!waited || awaitingUser(book)) return;
	for (const run of book.runs)
		if (run.phase === "Launched" && run.exec.silence !== undefined)
			run.exec.silence = silenceFrom(book, fact, run.exec.silence).silence;
}

/** 3.10: an interaction waits on the user until an answer is delivered and not refused. */
const awaitingUser = (book: Book) =>
	book.interactions.some(
		(item) =>
			!item.resolved &&
			(lastAnswer(book, item).delivery === undefined ||
				refusal(book, item) !== undefined),
	);

const lastAnswer = (book: Book, item: Interaction) => {
	const send = item.deliveries.map((index) => book.sends[index]).at(-1);
	return { send, delivery: send?.txs.at(-1) };
};

/**
 * 3.10 (10B): a refused answer stays Pending, naming the transmission its retryable outcome
 * refused and that outcome's code, while its delivery retries.
 */
function refusal(book: Book, item: Interaction) {
	const { send } = lastAnswer(book, item);
	const named = send?.txs.filter((tx) => tx.token !== undefined).at(-1);
	return !item.resolved &&
		send?.commandId !== undefined &&
		named?.n !== undefined &&
		named.consumption.tag !== "Accepted" &&
		named.retryable &&
		named.refusal !== undefined
		? {
				attempt: { commandId: send.commandId, transmission: named.n },
				code: named.refusal,
			}
		: undefined;
}

/** D53: a start or steer fails its input once, at a permanent outcome other than a rejected resume or Stop's own. */
function failInput(book: Book, send: Send, tx: Tx): void {
	if (!delivers(send) || tx.resumeRejected || tx.stopOwn) return;
	const input = book.inputs.get(send.effect.inputId);
	if (input?.runId === send.runId)
		// Gap (CONTRACT.md 1521-1523): only hold_exhausted names a code; any other uncoded failure
		// reuses provider_send_attempts_exhausted.
		input.failed ??= tx.permanent ?? "provider_send_attempts_exhausted";
}

/**
 * The first delivery-recovery probe: a start's or steer's deadline at the outcome plus probeMs
 * (3.7, D20). An answer has no probe (3.10).
 */
function openRecovery(book: Book, fact: Fact, send: Send, tx: Tx): void {
	if (delivers(send))
		tx.recovery ??= { at: fact.now + fact.policy.probeMs, opened: book.entry };
}

function effectOutcome(
	book: Book,
	fact: Fact,
	send: Send,
	tx: Tx,
	outcome: Extract<Evidence, { kind: "effect_outcome" }>["outcome"],
): Outcome {
	// 3101-3106: the returned call of an abort its Run's terminal left open ends it; an abandoned
	// start or steer waits for retirement instead (3113-3117).
	if (tx.mainEnded && !delivers(send)) tx.ended ??= "main";
	switch (outcome.tag) {
		case "succeeded":
			tx.transport = joinTransport(tx.transport, { tag: "Sent" });
			if (send.effect.kind === "end_session") {
				seal(tx);
				tx.ended ??= "evidence";
				sessionEnd(book, send.seq, fact.now, send.runnerId);
				return changed;
			}
			break;
		case "retryable":
			tx.retryable = true;
			tx.retryAt = outcome.retryAt;
			tx.refusal = outcome.code;
			tx.transport = joinTransport(tx.transport, {
				tag: "Retrying",
				at: outcome.retryAt,
			});
			if (send.probe?.deadline !== undefined && tx === send.txs.at(-1))
				// 3.7, D20: a probe's deadline is raised to a later retryAt.
				send.probe.deadline = {
					at: Math.max(send.probe.deadline.at, outcome.retryAt),
					opened: send.probe.deadline.opened,
				};
			break;
		case "not_sent":
			tx.notSent = true;
			tx.retryAt = outcome.retryAt;
			tx.transport = joinTransport(tx.transport, {
				tag: "Retrying",
				at: outcome.retryAt,
			});
			break;
		case "permanent": {
			// 3.4: an outcome with no live claim (the budget's exhaustion) names the latest claimed
			// transmission, so the claim opened for the retry never happened.
			const open = send.txs.at(-1);
			if (tx.n !== undefined && open !== tx && open?.token === undefined)
				send.txs.pop();
			tx.permanent = outcome.code;
			tx.resumeRejected = outcome.code === "native_resume_rejected";
			// 3.4 (CONTRACT.md 465, 476): a permanent outcome ends its control row, so no issue stays in
			// live after it; a raced outcome on the transmission joins its chains but revives nothing.
			if (tx.n !== undefined) tx.ended ??= "evidence";
			tx.transport = joinTransport(tx.transport, {
				tag: "Failed",
				code: outcome.code,
			});
			failInput(book, send, tx);
			// 8.5: a permanent outcome, a refusal included, fails the native command with its code.
			if (send.effect.kind === "send_native_command") {
				const index = book.sends.indexOf(send);
				const command = book.nativeCommands.find((item) => item.send === index);
				if (command !== undefined) {
					command.state = "Failed";
					command.code = outcome.code;
					command.deadline = undefined;
				}
			}
			// 3.10: a permanent refusal ends the answer's delivery, which resolves its interaction; a
			// reopened prompt's old send is not among its deliveries (CONTRACT.md 1019-1022).
			if (send.effect.kind === "deliver_answer") {
				const interaction = interactionOf(book, send.effect.interactionId);
				if (interaction?.deliveries.includes(book.sends.indexOf(send)))
					interaction.resolved = true;
			}
			break;
		}
		case "delivery_unknown":
			// 3.7, D20: an unknown delivery is never re-sent; a probe recovers it.
			tx.transport = joinTransport(tx.transport, { tag: "Unknown" });
			seal(tx);
			openRecovery(book, fact, send, tx);
			return changed;
	}
	// 3.4: main claims a control's row again after a retryable outcome on its latest claim, unless
	// a sweep's or a raced outcome already ended the row: Failed and Sent beat Retrying in the join
	// (CONTRACT.md 465, 476, 560-561), so a late retryable revives nothing.
	if (
		tx.n !== undefined &&
		tx === send.txs.at(-1) &&
		outcome.tag === "retryable" &&
		tx.transport.tag === "Retrying"
	)
		transmit(book, send, undefined);
	seal(tx);
	return changed;
}

/**
 * 3.4 session end: covers every transmission issued before `before` and the next start is fresh.
 * An end_session success covers only what issued before it (CONTRACT.md 535-537).
 */
function sessionEnd(
	book: Book,
	before: number,
	now: number,
	runnerId?: string | null,
): boolean {
	let moved = book.freshSince !== book.seq;
	book.freshSince = book.seq;
	book.coveredBefore = Math.max(book.coveredBefore, before);
	for (const send of book.sends)
		for (const tx of send.txs)
			if (
				tx.seq < before &&
				(tx.sealed === undefined ||
					tx.ended === undefined ||
					tx.covered === undefined)
			) {
				seal(tx);
				tx.covered ??= "session_ended";
				tx.ended ??= "session_ended";
				moved = true;
			}
	for (const run of book.runs)
		if (
			run.phase !== "Ended" &&
			run.exec.evidence &&
			run.exec.endedBy === undefined &&
			(runSends(book, run).some((send) =>
				send.txs.some((tx) => tx.seq < before),
			) ||
				book.wakes.some(
					(wake) => wake.runId === run.runId && wake.seq < before,
				))
		) {
			run.exec.endedBy = "session_ended";
			moved = true;
		}
	// 8.3: it covers the wake executions opened before it.
	for (const wake of book.wakes)
		if (wake.seq < before && wake.ended === undefined) {
			wake.ended = "session_ended";
			moved = true;
		}
	return endSessionWork(book, before, now, runnerId) || moved;
}

/**
 * Session end resolves every interaction (3.10) and ends its Task Runs, or its one runner's,
 * stopped (8.4, hyx7k.7): those opened before what ends it was issued. A run holds the next issue's
 * seq, so one at `before` opened just ahead of it; one with none is from an earlier build.
 */
function endSessionWork(
	book: Book,
	before: number,
	now: number,
	runnerId?: string | null,
): boolean {
	const asked = book.interactions.filter(({ resolved }) => !resolved);
	for (const interaction of asked) interaction.resolved = true;
	const over = book.taskRuns.filter(
		(run) =>
			run.state !== "Ended" &&
			(run.seq ?? 0) <= before &&
			(runnerId === undefined || run.runnerId === runnerId),
	);
	for (const run of over) loseRun(run, "Conduit ended the process", now, true);
	const dropped = dropNote(book, before);
	return dropped || asked.length + over.length > 0;
}

/** An answer resolved to its send and transmission (3.4). */
interface Answered {
	readonly send: Send;
	readonly tx: Tx;
	readonly run: Run | undefined;
	/** The send is its Run's current execution's and its work has not ended (hasAuthority). */
	readonly live: boolean;
	/** The fact's minting, for an answer that issues a follow-up probe (3128-3132). */
	readonly step: Step;
}

type EvidenceClass =
	| "lifecycle"
	| "receipt"
	| "hold"
	| "outcome"
	| "probe"
	| "background"
	| "interaction"
	| "command";
interface EvidenceRule<K extends Evidence["kind"]> {
	readonly class: EvidenceClass;
	/** 3.4: whether the send can produce it as an Answer; a kind it cannot is Rejected. */
	readonly produces: (send: Send) => boolean;
	readonly merge: (
		book: Book,
		fact: Fact,
		at: Answered,
		evidence: Extract<Evidence, { readonly kind: K }>,
	) => Outcome;
}
/** 3.2: keyed by every Evidence kind, so a missing kind is a compile error. */
export type EvidenceTable = {
	readonly [K in Evidence["kind"]]: EvidenceRule<K>;
};

const runEnd = (book: Book) => nativePolicies[book.provider].runEnd;
/** Section 9's fence membership, idle proof and work-ended column (CONTRACT.md 3076-3093). */
const rules = (book: Book): ProviderDecisionRules =>
	nativePolicies[book.provider].rules;
const never = () => false;
/** 3.4, 8.3, D61: background evidence and a native command's receipts are never an answer. */
const unsolicitedOnly = () =>
	rejected("unsolicited evidence is never an answer (3.4, 8.3, D61)");
const held = (send: Send) => send.held;

function liveness(
	book: Book,
	_fact: Fact,
	{ tx, run, live }: Answered,
	evidence: Extract<Evidence, { kind: "started" | "activity" }>,
): Outcome {
	const before = tx.consumption.tag;
	tx.consumption = joinConsumption(tx.consumption, { tag: "Observed" });
	seal(tx);
	const moved = before !== tx.consumption.tag;
	if (!live || run === undefined) return moved ? changed : noop();
	const exec = run.exec;
	const first =
		!exec.evidence || (evidence.kind === "activity" && !exec.activity);
	// 11A: activity after a result is a new phase where the owned execution ends the Run.
	const phase =
		evidence.kind === "activity" &&
		exec.result &&
		!exec.afterResult &&
		runEnd(book) === "query_ended";
	exec.evidence = true;
	if (evidence.kind === "activity") exec.activity = true;
	if (phase) {
		exec.afterResult = true;
		exec.settle = undefined;
	}
	// 3.8 activity throttling: only repeats within one phase are dropped.
	return first || phase || moved ? changed : noop();
}

const evidenceTable: EvidenceTable = {
	started: { class: "lifecycle", produces: delivers, merge: liveness },
	activity: { class: "lifecycle", produces: delivers, merge: liveness },
	result: {
		class: "lifecycle",
		produces: delivers,
		merge(book, fact, { send, tx, run }, evidence) {
			tx.resulted = true;
			tx.consumption = joinConsumption(tx.consumption, { tag: "Observed" });
			seal(tx);
			const authority =
				run !== undefined &&
				run.phase !== "Ended" &&
				send.exec === run.exec.n &&
				(tx.ended === undefined || tx.ended === "evidence") &&
				// 3.4: a covered transmission's evidence changes nothing, its work ended by evidence first too.
				tx.covered === undefined;
			const byResult = runEnd(book) === "result";
			if (!authority) return changed;
			run.exec.evidence = true;
			run.exec.result = true;
			run.exec.afterResult = false;
			run.exec.fold.push({
				seq: send.seq,
				outcome: evidence.outcome,
				code: evidence.error?.code,
				retryable: evidence.error?.retryable ?? false,
			});
			if (byResult) run.exec.endEvidence = true;
			// 11A, 3.7: Settling holds the result until the owned execution ends, fixed at the result.
			else
				run.exec.settle ??= {
					at: fact.now + fact.policy.settleMs,
					opened: book.entry,
				};
			return changed;
		},
	},
	query_ended: {
		class: "lifecycle",
		produces: delivers,
		merge(book, fact, { tx, run, live, step }) {
			// 9: query_ended ends only an owned execution's work, and its own by the work-ended column.
			if (runEnd(book) !== "query_ended") return noop();
			if (tx.label !== null) queryEnded(book, fact, step, tx.label);
			if (live && run !== undefined) run.exec.endEvidence = true;
			return changed;
		},
	},
	input_accepted: {
		class: "receipt",
		produces: delivers,
		merge(_book, _fact, { tx }, evidence) {
			const nativeId = evidence.nativeMessageId;
			if (
				nativeId !== undefined &&
				tx.nativeMessageId !== undefined &&
				tx.nativeMessageId !== nativeId
			)
				return rejected("a contradicting native id (3.4, 6C)");
			const moved =
				tx.consumption.tag !== "Accepted" ||
				(tx.nativeMessageId === undefined && nativeId !== undefined);
			tx.nativeMessageId ??= nativeId;
			tx.consumption = joinConsumption(tx.consumption, { tag: "Accepted" });
			seal(tx);
			return moved ? changed : noop("a duplicate acceptance (12A)");
		},
	},
	input_declined: {
		class: "receipt",
		produces: delivers,
		merge(_book, _fact, { tx }) {
			const before = JSON.stringify(tx.consumption);
			const moved = !tx.declined;
			tx.declined = true;
			tx.consumption = joinConsumption(tx.consumption, {
				tag: "NotConsumed",
				why: "declined",
			});
			seal(tx);
			return moved || before !== JSON.stringify(tx.consumption)
				? changed
				: noop("a duplicate decline (12A)");
		},
	},
	accounting: {
		class: "receipt",
		produces: delivers,
		merge(_book, _fact, { tx }) {
			if (tx.accounted) return noop("a duplicate accounting receipt (12A)");
			tx.accounted = true;
			return changed;
		},
	},
	effect_outcome: {
		class: "outcome",
		produces: (send) => !send.held,
		merge: (book, fact, { send, tx }, evidence) =>
			// 3.4 (CONTRACT.md 465-471, D48): not_sent is only a probe's, stop_task's or
			// cancel_request's; a native command never gets one (8.5).
			evidence.outcome.tag === "not_sent" &&
			send.effect.kind !== "probe" &&
			send.effect.kind !== "stop_task" &&
			send.effect.kind !== "cancel_request"
				? rejected(`${send.effect.kind} cannot produce not_sent evidence (3.4)`)
				: effectOutcome(book, fact, send, tx, evidence.outcome),
	},
	runner_reply: {
		class: "hold",
		produces: held,
		merge: (book, fact, { send, tx }, evidence) =>
			effectOutcome(
				book,
				fact,
				send,
				tx,
				evidence.outcome.tag === "succeeded"
					? { tag: "succeeded" }
					: { tag: "permanent", code: evidence.outcome.code },
			),
	},
	// A known token's run.dispatched is a repeat; a fresh one binds before the table (3.4).
	run_dispatched: {
		class: "hold",
		produces: held,
		merge: () => noop("repeated run.dispatched"),
	},
	run_released: {
		class: "hold",
		produces: held,
		merge(_book, _fact, { tx }, { reason }) {
			// 4.11: the runner returned the hold; a rejected resume never reached the agent (D48).
			tx.released = true;
			if (reason === "ResumeRejected") {
				tx.resumeRejected = true;
				tx.transport = joinTransport(tx.transport, {
					tag: "Failed",
					code: "native_resume_rejected",
				});
			} else {
				// 4.8, 9: a hold released by Stop is Stop's own, never retried.
				tx.stopOwn = typeof reason === "object" && reason.why === "interrupted";
				tx.consumption = joinConsumption(tx.consumption, {
					tag: "NotConsumed",
					why: "released",
				});
			}
			seal(tx);
			return changed;
		},
	},
	delivery_indeterminate: {
		class: "hold",
		produces: held,
		merge(book, fact, { send, tx }) {
			tx.transport = joinTransport(tx.transport, { tag: "Unknown" });
			seal(tx);
			openRecovery(book, fact, send, tx);
			return changed;
		},
	},
	journal_answer: {
		class: "hold",
		produces: held,
		merge(_book, _fact, { tx }, { answer }) {
			if (answer === "uncertain") return noop();
			// 9: absent closes the hold; the work-ended column reads it after the merge.
			if (answer !== "absent")
				tx.consumption = joinConsumption(tx.consumption, { tag: "Observed" });
			seal(tx);
			return changed;
		},
	},
	probe_result: {
		class: "probe",
		produces: (send) => send.effect.kind === "probe",
		merge(book, fact, { send, tx, step }, { finding }) {
			const pending = send.probe;
			if (pending === undefined)
				return rejected("probe_result for a non-probe (3.4)");
			const target = pending.target.tag;
			if (
				finding.tag !== "native_busy" &&
				(target === "input"
					? finding.tag === "native_idle"
					: finding.tag !== "native_idle")
			)
				return rejected(`${finding.tag} cannot answer a ${target} probe (3.4)`);
			const subjectSend =
				pending.subject === undefined
					? undefined
					: book.sends[pending.subject.send];
			const subject =
				pending.subject === undefined
					? undefined
					: subjectSend?.txs[pending.subject.tx];
			if (
				finding.tag === "input_present" &&
				finding.nativeMessageId !== undefined &&
				subjectSend?.txs.some(
					(item) =>
						item.nativeMessageId !== undefined &&
						item.nativeMessageId !== finding.nativeMessageId,
				)
			)
				return rejected("a contradicting native id (3.4, 6C)");
			tx.consumption = joinConsumption(tx.consumption, { tag: "Observed" });
			seal(tx);
			if (pending.done) return noop("late probe answer");
			// 3.7: busy is no finding; the probe re-probes at its deadline.
			if (finding.tag === "native_busy") return changed;
			pending.done = true;
			pending.deadline = undefined;
			switch (finding.tag) {
				case "input_present":
					if (subject !== undefined) {
						subject.nativeMessageId ??= finding.nativeMessageId;
						subject.consumption = joinConsumption(subject.consumption, {
							tag: "Observed",
						});
						seal(subject);
					}
					break;
				case "input_absent":
					if (subject === undefined) break;
					// 9 (CONTRACT.md 3128-3132): the live check found OpenCode running a prompt whose request
					// was lost, so its absent reading counts only once an idle read issued after it agrees.
					if (runEnd(book) === "query_ended" && send.effect.kind === "probe")
						probe(
							book,
							fact,
							step,
							send.effect.runId,
							{ tag: "native_session" },
							pending.subject,
						);
					else markAbsent(subject);
					break;
				case "native_idle": {
					// 9: an idle probe covers the fence members issued before it its idle proof names.
					const policy = rules(book);
					for (const other of book.sends)
						if (policy.fences(other.effect))
							for (const item of other.txs)
								if (
									item.seq < tx.seq &&
									item.ended === undefined &&
									policy.idleCovers(
										other.effect,
										item.resulted || consumptionRank[item.consumption.tag] >= 2,
									)
								)
									item.ended = "evidence";
					// 8.3, D26: and every wake execution begun before it was issued (533-535).
					for (const wake of book.wakes)
						if (wake.seq <= tx.seq) wake.ended ??= "own";
					// 3128-3132: the idle read after an OpenCode absent one settles it, unless the send was
					// seen running since.
					if (
						subject !== undefined &&
						consumptionRank[subject.consumption.tag] < 2
					)
						markAbsent(subject);
					break;
				}
			}
			return changed;
		},
	},
	interaction_requested: {
		class: "interaction",
		produces: delivers,
		merge: (book, fact, { tx }, evidence) =>
			tx.label === null
				? noop("an interaction needs a label (3.10)")
				: requestInteraction(book, fact, tx.label, evidence),
	},
	interaction_resolved: {
		class: "interaction",
		produces: never,
		merge: () => rejected("interaction_resolved is never an answer (3.4, D61)"),
	},
	command_lifecycle: {
		class: "command",
		produces: delivers,
		merge: (_book, _fact, { send, tx }, evidence) => {
			// D21: a held start's or steer's receipt names its hold's commandId.
			if (evidence.commandId !== send.commandId)
				return rejected("a command receipt naming another commandId (D21)");
			if (evidence.state === "cancelled" && tx.consumption.tag === "None") {
				// 9: cancelled before started is NotConsumed{cancelled}, Stop's own.
				tx.stopOwn = true;
				tx.consumption = { tag: "NotConsumed", why: "cancelled" };
			} else if (evidence.state === "started")
				tx.consumption = joinConsumption(tx.consumption, {
					tag: "Observed",
				});
			seal(tx);
			return changed;
		},
	},
	command_result: { class: "command", produces: never, merge: unsolicitedOnly },
	tasks_snapshot: {
		class: "background",
		produces: never,
		merge: unsolicitedOnly,
	},
	tasks_confirmed: {
		class: "background",
		produces: never,
		merge: unsolicitedOnly,
	},
	task_event: { class: "background", produces: never, merge: unsolicitedOnly },
	main_thread_idle: {
		class: "background",
		produces: never,
		merge: unsolicitedOnly,
	},
	turn_started: {
		class: "background",
		produces: never,
		merge: unsolicitedOnly,
	},
	turn_ended: { class: "background", produces: never, merge: unsolicitedOnly },
};

/** 9: input_absent ends probing and leaves the send unconsumed; a later acceptance beats it. */
function markAbsent(tx: Tx): void {
	tx.absent = true;
	tx.consumption = joinConsumption(tx.consumption, {
		tag: "NotConsumed",
		why: "absent",
	});
	seal(tx);
}

/** 3.10: an interaction belongs to the label its evidence names; it is requested once. */
function requestInteraction(
	book: Book,
	fact: Fact,
	label: Label,
	evidence: Extract<Evidence, { kind: "interaction_requested" }>,
): Outcome {
	const asked = interactionOf(book, evidence.interactionId);
	// 3.10 (CONTRACT.md 1019-1022): main re-asks, under the same id, a prompt whose answer failed
	// for good unconsumed; it is a new request (Pending, answerable again), so it replaces the old one.
	if (
		asked?.resolved === true &&
		!delivering(book, asked) &&
		asked.deliveries.some((index) =>
			book.sends[index]?.txs.some((tx) => tx.permanent !== undefined),
		)
	)
		book.interactions.splice(book.interactions.indexOf(asked), 1);
	else if (asked !== undefined) return noop("interaction already requested");
	book.interactions.push({
		interactionId: evidence.interactionId,
		kind: evidence.interactionKind,
		label,
		deliveries: [],
		resolved: false,
		timeout:
			evidence.interactionKind === "permission" &&
			fact.policy.permissionMs !== undefined
				? { at: fact.now + fact.policy.permissionMs, opened: book.entry }
				: null,
	});
	return changed;
}

/** 3.10: the interaction's first answer, delivered to its label's live Run under `commandId`. */
function deliverAnswer(
	book: Book,
	interaction: Interaction,
	answer: unknown,
	commandId: string,
): void {
	interaction.answer ??= answer;
	const run = labelRuns(book, interaction.label).find(
		(item) => item.phase !== "Ended",
	);
	const send = issueControl(
		book,
		{
			kind: "deliver_answer",
			runId: run?.runId ?? null,
			label: interaction.label,
			interactionId: interaction.interactionId,
			answer: interaction.answer,
		},
		commandId,
	);
	interaction.deliveries.push(book.sends.indexOf(send));
}

/** Correlates `kind` with its evidence for the table lookup. */
function merge<K extends Evidence["kind"]>(
	book: Book,
	fact: Fact,
	at: Answered,
	kind: K,
	evidence: Extract<Evidence, { readonly kind: K }>,
): Outcome {
	const rule: EvidenceRule<K> = evidenceTable[kind];
	return rule.produces(at.send)
		? rule.merge(book, fact, at, evidence)
		: rejected(`${at.send.effect.kind} cannot produce ${kind} evidence (3.4)`);
}

/** 3.4: run.dispatched binds a fresh token to the issue its commandId names in its Run. */
function dispatched(
	book: Book,
	fact: Fact,
	token: SendToken,
	evidence: Extract<Evidence, { kind: "run_dispatched" }>,
): Outcome {
	const runner = book.runners.get(evidence.runnerId);
	if (runner?.retired === true)
		return noop("no hold is written on a retired runner (4.3)");
	const run = findRun(book, book.mainRuns.get(evidence.runId)?.runId);
	if (run === undefined) return noop("unknown or never-issued token (3.4)");
	// H3, 4.3 step 2 (CONTRACT.md 1514-1518, 1560-1563), 12A (891-894): a hold for an Ended Run,
	// a dropped issue's included, finds no running send and the feeder drops it, so it binds nothing.
	if (run.phase === "Ended")
		return noop("an Ended Run's hold finds no running send (H3)");
	const heldSends = book.sends
		.filter(delivers)
		.filter((send) => send.held && send.runId === run.runId);
	let send = heldSends
		.filter((item) => item.commandId === evidence.commandId)
		.at(-1);
	if (send !== undefined) {
		// 3.6 D50: a relaunch is a new transmission of the same issue, in a new execution. Main's
		// fresh-run run.requested (3.4, 4.8) may have launched it already, its issue pending there.
		if (run.phase === "Queued" || send.exec !== run.exec.n) {
			const { effect } = send;
			if (run.phase === "Queued") launch(book, fact, run);
			send =
				deliverySends(book, run).find(
					(item) =>
						item.held &&
						item.commandId === undefined &&
						item.effect.inputId === effect.inputId,
				) ??
				issue(
					book,
					effect.kind === "start"
						? { ...effect, mode: nextMode(book) }
						: effect,
					true,
				);
			send.commandId = evidence.commandId;
		}
	} else {
		// CONTRACT.md 429-431: commandId names the start or steer of the input whose id it is. One
		// naming no input (a fixed trace's opaque id) binds the Run's first unbound send. 3.6 D50
		// (CONTRACT.md 671-678): of its current execution, so main's relaunch binds its own issue,
		// not the one the unlaunch dropped.
		const named = book.inputs.has(evidence.commandId);
		send = heldSends.find(
			(item) =>
				item.exec === run.exec.n &&
				item.commandId === undefined &&
				(!named || item.effect.inputId === evidence.commandId),
		);
		if (send === undefined) return noop("unknown or never-issued token (3.4)");
		send.commandId = evidence.commandId;
	}
	// holdRun counts n per commandId across a relaunch (4.3); an unheld try took no hold.
	const holds = book.sends
		.filter((item) => item.held && item.commandId === evidence.commandId)
		.flatMap((item) => item.txs)
		.filter((tx) => !tx.unheld).length;
	if (evidence.transmission !== holds + 1)
		return rejected("run.dispatched transmission out of order (4.3)");
	// L2: a pending held send resolves at its own run_dispatched to the runner it names, and a
	// case 2 send following its start resolves with it.
	if (send.runnerId === null) {
		const startSeq = send.seq;
		for (const item of book.sends)
			if (
				item === send ||
				(item.follows === startSeq && item.runnerId === null)
			) {
				item.runnerId = evidence.runnerId;
				item.label = runner?.latest ?? null;
				for (const tx of item.txs)
					if (tx.runnerId === null) {
						tx.runnerId = evidence.runnerId;
						tx.label = item.label;
					}
			}
	}
	transmit(book, send, token, evidence.runnerId, runner?.latest ?? send.label);
	return changed;
}

type TaskList = Extract<Evidence, { readonly kind: "tasks_snapshot" }>;
type ListedTask = TaskList["tasks"][number];

/**
 * 8.3: a runner's list says which of its runs are live and that its tasks are Known. An entry it
 * cannot name marks it until a list has none (hyx7k.14). conduit-test-hyx7k.2 (F5): a list that
 * changes neither writes nothing. hyx7k.16: an earlier query's list was undelivered when its query
 * was replaced. It applies to its runs only: the latest query's own list settles the tasks, and once
 * it has, the earlier one is out of date.
 */
function replaceTasks(
	book: Book,
	fact: Fact,
	runner: LiveRunner,
	label: Label,
	older: boolean,
	{ tasks: listed, receivedAt = fact.now }: TaskList,
	unchanged: (diagnostic: string) => Outcome,
): Outcome {
	if (older && runner.tasks === "Known")
		return unchanged("an earlier query's list, its successor's known (8.3)");
	const before = JSON.stringify([book.taskRuns, runner]);
	const unnamed = listRuns(
		book,
		{ now: fact.now, receivedAt },
		splitLabel(label).runnerId,
		listed,
		!older && runner.tasks === "Unknown",
	);
	if (!older) {
		runner.tasks = "Known";
		runner.unnamed = unnamed || undefined;
	}
	if (JSON.stringify([book.taskRuns, runner]) === before)
		return unchanged("task list unchanged (F5)");
	book.snapshotEntry++;
	openRetireGate(book);
	return changed;
}

/**
 * hyx7k.16: all the runner had to report has landed, so its last list stands, an entry in it the
 * ledger cannot name included.
 */
function confirmTasks(
	book: Book,
	fact: Fact,
	label: Label,
	older: boolean,
	{
		receivedAt = fact.now,
	}: Extract<Evidence, { readonly kind: "tasks_confirmed" }>,
	unchanged: (diagnostic: string) => Outcome,
): Outcome {
	const { runnerId } = splitLabel(label);
	const runner = book.runners.get(runnerId);
	if (runner?.retired !== false || older || runner.tasks === "Known")
		return unchanged("a confirmation settles only an Unknown list (8.3)");
	runner.tasks = "Known";
	restartChecks(book, runnerId, receivedAt);
	book.snapshotEntry++;
	openRetireGate(book);
	return changed;
}

/** What settles an Unknown list restarts the 60 s its runner's checking runs wait off-list. */
function restartChecks(book: Book, runnerId: string, receivedAt: number): void {
	for (const run of runnerRuns(book, runnerId))
		if (run.checking !== undefined)
			run.checking = offListCheck(book, receivedAt);
}

/** Run ids first, in open order, so a list's own runs open before its bare task ids resolve. */
const listOrder = (
	book: Book,
	{ key: a }: ListedTask,
	{ key: b }: ListedTask,
) =>
	Number(a.runId === undefined) - Number(b.runId === undefined) ||
	Number(openedBefore(book, b, a)) - Number(openedBefore(book, a, b));

/** 8.3: a list omits a foreground run and a paused one, and a stopped one waits on its Stop (8.4). */
const belongsOnList = (run: TaskRun) =>
	run.state === "Open" && run.backgrounded && run.pausedAt === undefined;

/**
 * 8.3 (hyx7k.4): a runner's latest list. A run it names takes its facts and stops checking; a
 * run it omits starts, if it belongs on one. Returns whether it has an entry the ledger cannot
 * name: a bare task id of no open run, unless ambient (hyx7k.14).
 */
function listRuns(
	book: Book,
	{ now, receivedAt }: { readonly now: number; readonly receivedAt: number },
	runnerId: string,
	listed: readonly ListedTask[],
	fresh: boolean,
): boolean {
	const named = new Set<TaskRun>();
	let unnamed = false;
	for (const entry of [...listed].sort((a, b) => listOrder(book, a, b))) {
		const run = listedRun(book, now, runnerId, entry.key);
		if (run === undefined) {
			unnamed ||= entry.key.runId === undefined && !entry.ambient;
			continue;
		}
		// A bare id naming a run this list already named adds nothing to it.
		if (named.has(run)) continue;
		named.add(run);
		mergeListed(run, entry);
		run.checking = undefined;
	}
	if (fresh) restartChecks(book, runnerId, receivedAt);
	for (const run of runnerRuns(book, runnerId))
		if (!named.has(run) && belongsOnList(run))
			run.checking ??= offListCheck(book, receivedAt);
	return unnamed;
}

/**
 * The run a list entry names. A run id names its held run, or opens a new one unless late. A bare
 * entry says its task is live, so it names the task's latest open run.
 */
function listedRun(
	book: Book,
	now: number,
	runnerId: string,
	key: TaskKey,
): TaskRun | undefined {
	if (key.runId === undefined)
		return latestOf(
			book,
			runnerRuns(book, runnerId).filter((run) => run.key.taskId === key.taskId),
		);
	const held = heldRun(book, key);
	if (held !== undefined) return held.runnerId === runnerId ? held : undefined;
	return late(book, key) ? undefined : addRun(book, now, runnerId, key);
}

/** The last to arrive wins, on an ended run too. */
function mergeDisplay(
	run: TaskRun,
	facts: Pick<
		ListedTask,
		"taskType" | "subagentType" | "description" | "ambient"
	>,
): void {
	run.taskType = facts.taskType;
	run.subagentType = facts.subagentType ?? run.subagentType;
	run.description = facts.description;
	run.ambient = facts.ambient;
}
function mergeListed(run: TaskRun, entry: ListedTask): void {
	mergeDisplay(run, entry);
	run.backgrounded = true;
}
/** What an update and an end both carry. The provider's paused total wins over the ledger's clock. */
function mergeReport(
	run: TaskRun,
	{ description, pausedMs }: Exclude<TaskRunEvent, { readonly tag: "started" }>,
): void {
	run.description = description ?? run.description;
	run.pausedMs = pausedMs ?? run.pausedMs;
}

type TaskEvent = Extract<Evidence, { readonly kind: "task_event" }>;

function taskEvent(
	book: Book,
	fact: Fact,
	runnerId: string,
	retired: boolean,
	reported: TaskEvent,
	unchanged: (diagnostic?: string) => Outcome,
): Outcome {
	const before = JSON.stringify(book.taskRuns);
	const shown = confirmable(book, runnerId);
	applyTaskFact(book, fact, runnerId, retired, reported);
	if (confirmable(book, runnerId) !== shown) {
		book.snapshotEntry++;
		openRetireGate(book);
	}
	return JSON.stringify(book.taskRuns) === before
		? unchanged("task fact changes no run (8.3, F4)")
		: changed;
}

/**
 * 8.3 (hyx7k.4): one run's own evidence, in the order its runner reported it. started opens a run,
 * or merges into the one it names; updated changes only a held run; ended ends one. Its query is no
 * second order (hyx7k.16). From another runner or a retired one only a real outcome applies.
 */
function applyTaskFact(
	book: Book,
	fact: Fact,
	runnerId: string,
	retired: boolean,
	{ key, event }: TaskEvent,
): void {
	const run = namedRun(book, runnerId, key);
	const own = !retired && (run === undefined || run.runnerId === runnerId);
	if (event.tag === "ended") {
		if (run !== undefined || key.runId !== undefined)
			endRun(
				book,
				fact.now,
				run ?? addRun(book, fact.now, runnerId, key, own),
				event,
				own,
			);
		return;
	}
	if (!own) return;
	if (event.tag === "started")
		startRun(book, fact.now, runnerId, key, run, event);
	else if (run !== undefined) updateRun(run, fact.now, event);
}

/**
 * A start tells the run it names what it knows, and opens a new one unless it is late or names no
 * run id.
 */
function startRun(
	book: Book,
	now: number,
	runnerId: string,
	key: TaskKey,
	held: TaskRun | undefined,
	event: Extract<TaskRunEvent, { readonly tag: "started" }>,
): void {
	if (key.runId === undefined || (held === undefined && late(book, key)))
		return;
	const run = held ?? addRun(book, now, runnerId, key);
	mergeDisplay(run, event);
	run.backgrounded ||= event.backgrounded;
	run.toolCallId ??= event.toolCallId;
	run.cwd ??= event.cwd;
	run.awaitedBy ??= event.awaitedBy;
	// F14: a nested run's parent is its parent task's latest run when its start came.
	if (event.parentTaskId !== undefined)
		run.parent ??= namedRun(book, runnerId, {
			taskId: event.parentTaskId,
		})?.key;
}

/** Only a run that has not ended pauses. Its pause clock runs until the provider reports its own total. */
function updateRun(
	run: TaskRun,
	now: number,
	event: Extract<TaskRunEvent, { readonly tag: "updated" }>,
): void {
	run.backgrounded ||= event.backgrounded ?? false;
	if (run.state !== "Ended" && event.paused === true) {
		run.pausedAt ??= now;
		run.checking = undefined;
	} else if (event.paused === false) foldPause(run, now);
	mergeReport(run, event);
}

/**
 * C: a real outcome is final (F3), and lost yields to one; a run the ledger never saw is recorded
 * ended (F12). Codex reports a command it terminated as failed, so of a run a person had stopped that
 * says stopped (hyx7k.7). An end that changes nothing leaves the wake's task attribution alone; one that
 * applies is the latest ended task, a wake Run's wakeTask when its turn_started names none (8.3).
 */
function endRun(
	book: Book,
	now: number,
	run: TaskRun,
	event: Extract<TaskRunEvent, { readonly tag: "ended" }>,
	own: boolean,
): void {
	if (run.outcome === undefined || run.outcome === "lost") {
		const asked = run.state === "Stopping" || run.reason === "stop unconfirmed";
		foldPause(run, now);
		run.state = "Ended";
		run.outcome =
			asked && event.outcome === "failed" ? "stopped" : event.outcome;
		run.error = event.error;
		run.reason = undefined;
		run.checking = undefined;
		run.stopBy = undefined;
		book.lastNotified = run.key;
	}
	if (own) mergeReport(run, event);
}

/** The capability a provider needs to report a kind of evidence; the other kinds need none. */
const EVIDENCE_NEEDS: Partial<
	Record<
		Unsolicited["kind"],
		"backgroundTasks" | "commandReceipts" | "wakeTurns"
	>
> = {
	tasks_snapshot: "backgroundTasks",
	task_event: "backgroundTasks",
	main_thread_idle: "backgroundTasks",
	command_lifecycle: "commandReceipts",
	command_result: "commandReceipts",
	turn_ended: "commandReceipts",
	turn_started: "wakeTurns",
};

/** Why a provider can't report a kind of evidence, or undefined when it can. */
function unreportedKind(
	provider: Book["provider"],
	kind: Unsolicited["kind"],
): string | undefined {
	const needs = EVIDENCE_NEEDS[kind];
	if (needs === undefined || nativePolicies[provider].capabilities[needs])
		return undefined;
	return {
		backgroundTasks: `${provider} reports no background tasks (8.1)`,
		commandReceipts: `${kind} is Claude's (3.4, 9, D46)`,
		wakeTurns: `${provider} starts no unsolicited turn (8.3)`,
	}[needs];
}

/** 8.3: a label's tasks at its start: known when none can be open, else unknown until listed. */
const startingTasks = (book: Book, none: boolean) =>
	none || !nativePolicies[book.provider].capabilities.backgroundTasks
		? "Known"
		: "Unknown";

/**
 * 8.4, L5, D44: a label newer than its live runner's latest raises it, ending the old label's scope.
 * The new query's tasks are unknown until it lists or confirms them, unless the old one's end came
 * first (hyx7k.8): then nothing is open, and what the new one starts it reports.
 */
function raiseLabel(book: Book, runner: LiveRunner, label: Label): boolean {
	if (splitLabel(label).querySeq <= splitLabel(runner.latest).querySeq)
		return false;
	decideLostWork(book, runner);
	runner.latest = label;
	runner.tasks = startingTasks(book, runner.over === true);
	runner.unnamed = undefined;
	runner.over = undefined;
	book.snapshotEntry++;
	openRetireGate(book);
	return true;
}

/** 3.4, 3.10, 8.3: evidence no send produced, under the label it names. */
function unsolicited(
	book: Book,
	fact: Fact,
	step: Step,
	observation: Extract<
		Extract<LedgerCommand, { verb: "observe" }>["observation"],
		{ tag: "Unsolicited" }
	>,
): Outcome {
	const { label, kind } = observation;
	const unreported = unreportedKind(book.provider, kind);
	if (unreported !== undefined) return rejected(unreported);
	// L1 (CONTRACT.md 353-355): a runner not started has no authority and changes nothing.
	const { runnerId, querySeq } = splitLabel(label);
	const runner = book.runners.get(runnerId);
	if (runner === undefined || runner.latest === null)
		return noop("a runner not started has no authority (L1)");
	// L1 item 4: a retired runner's labels are older, as is one below its latest querySeq.
	const older = runner.retired || querySeq < splitLabel(runner.latest).querySeq;
	const raised = !runner.retired && raiseLabel(book, runner, label);
	const unchanged = (diagnostic?: string) =>
		raised ? changed : noop(diagnostic);
	const wake = book.wakes.find(
		(item) => item.label === label && item.ended === undefined,
	);
	switch (kind) {
		case "tasks_snapshot":
			if (runner.retired) return unchanged("retired runner's list (L1.4)");
			return replaceTasks(
				book,
				fact,
				runner,
				label,
				older,
				observation,
				unchanged,
			);
		case "tasks_confirmed":
			return confirmTasks(book, fact, label, older, observation, unchanged);
		case "task_event":
			return taskEvent(
				book,
				fact,
				runnerId,
				runner.retired,
				observation,
				unchanged,
			);
		case "main_thread_idle":
			// hyx7k.15: it names no turn, so neither its query's age nor a wake is asked about.
			return endAwaited(book, runnerId, observation.interrupted, fact.now)
				? changed
				: unchanged();
		case "turn_started": {
			if (older) return unchanged("older label gives no wake Run (L1.4)");
			const inputRun = activeInputRun(book);
			const wakeRun = activeWakeRun(book);
			// 8.3 (CONTRACT.md 2837-2840, D28): with no active Run a turn_started records a wake Run,
			// opening its label's wake execution or re-arming one still outstanding as that Run's.
			if (
				wake !== undefined &&
				(inputRun !== undefined ||
					(wakeRun !== undefined && wake.runId === wakeRun.runId))
			)
				return unchanged(
					"wake execution already outstanding under the active Run",
				);
			let runId: string | undefined;
			if (inputRun === undefined) {
				if (wakeRun === undefined) {
					runId = step.newId();
					book.runs.push({
						runId,
						origin: "wake",
						wakeTask: observation.wakeTask ?? book.lastNotified,
						wakeLabels: [label],
						inputs: [],
						phase: "Launched",
						asked: false,
						exec: { ...newExec(1), evidence: true, ...silenceFrom(book, fact) },
					});
				} else {
					wakeRun.wakeLabels.push(label);
					runId = wakeRun.runId;
				}
			}
			if (wake === undefined) book.wakes.push({ label, runId, seq: book.seq });
			else wake.runId = runId;
			return changed;
		}
		case "turn_ended":
			// 8.3, D59: a Claude wake's own end.
			if (wake === undefined)
				return unchanged("no wake execution on its label (8.3)");
			if (older) wake.older = true;
			wake.ended = "own";
			return changed;
		case "activity":
			return unchanged(
				wake === undefined ? "no wake execution on its label (8.3)" : undefined,
			);
		case "result": {
			if (wake === undefined) {
				// 3.4: a Claude result naming none, with no wake, answers each started send with no result.
				const started = book.sends.filter(delivers).filter((send) =>
					send.txs.some(
						(tx) =>
							tx.label === label &&
							// started: consumption Observed or Accepted; a release or decline is no start
							// (CONTRACT.md 501-505).
							(tx.consumption.tag === "Observed" ||
								tx.consumption.tag === "Accepted") &&
							!tx.resulted,
					),
				);
				if (
					!nativePolicies[book.provider].capabilities.commandReceipts ||
					started.length === 0
				)
					return unchanged("no wake execution on its label (8.3)");
				for (const send of started)
					for (const tx of send.txs) {
						if (tx.label !== label || tx.resulted) continue;
						const run = findRun(book, send.runId);
						const live =
							run !== undefined &&
							run.phase !== "Ended" &&
							send.exec === run.exec.n &&
							tx.ended === undefined;
						tx.answers.push(answerOf(observation));
						evidenceTable.result.merge(
							book,
							fact,
							{ send, tx, run, live, step },
							observation,
						);
						if (rules(book).workEnded(tx.answers)) tx.ended ??= "evidence";
					}
				return changed;
			}
			// 9: OpenCode's wake ends at its query_ended or a covering idle probe.
			if (runEnd(book) === "query_ended") return unchanged();
			if (older) wake.older = true;
			wake.ended = "result";
			wake.outcome = {
				seq: book.seq,
				outcome: observation.outcome,
				code: observation.error?.code,
				retryable: observation.error?.retryable ?? false,
			};
			return changed;
		}
		case "query_ended": {
			if (wake === undefined && runEnd(book) !== "query_ended")
				return unchanged("no wake execution on its label (8.3)");
			if (wake !== undefined) {
				if (older) wake.older = true;
				wake.ended = "own";
			}
			const moved =
				runEnd(book) === "query_ended" && queryEnded(book, fact, step, label);
			return moved || wake !== undefined ? changed : unchanged();
		}
		case "interaction_requested": {
			// Gap (CONTRACT.md 1041-1044, L1 349-350): an interaction raised on a retired runner's
			// label after its retirement stays Pending; the contract resolves only those Pending at the
			// retirement, so this follows the oracle.
			const outcome = requestInteraction(book, fact, label, observation);
			return raised ? changed : outcome;
		}
		case "interaction_resolved": {
			// D61: native or confirming an answer, by its interaction.
			const interaction = interactionOf(book, observation.interactionId);
			if (interaction === undefined || interaction.resolved) return unchanged();
			interaction.resolved = true;
			return changed;
		}
		case "command_lifecycle":
		case "command_result": {
			// D61 (CONTRACT.md 486-494): a native command's receipts are unsolicited, by its commandId.
			const command = book.nativeCommands.find(
				(item) => item.commandId === observation.commandId,
			);
			if (command === undefined)
				return unchanged("a command receipt naming no native command (D61)");
			// LI7 (CONTRACT.md 3430): older-label evidence changes nothing, its send's own label aside.
			if (
				older &&
				!book.sends[command.send]?.txs.some((tx) => tx.label === label)
			)
				return unchanged("older-label command receipt (LI7)");
			// 8.5: the deadline pauses while queued and resumes with the time it had left.
			switch (
				observation.kind === "command_result" ? "completed" : observation.state
			) {
				case "queued":
					if (command.deadline !== undefined)
						command.remaining = Math.max(0, command.deadline.at - fact.now);
					command.deadline = undefined;
					command.state = "Queued";
					break;
				case "started":
					command.deadline ??= {
						at: fact.now + command.remaining,
						opened: book.entry,
					};
					command.state = "Started";
					break;
				case "completed":
					command.deadline = undefined;
					command.state = "Completed";
					break;
				case "cancelled":
					command.deadline = undefined;
					command.state = "Cancelled";
			}
			return changed;
		}
	}
}

function observe(
	book: Book,
	fact: Fact,
	step: Step,
	observation: Extract<LedgerCommand, { verb: "observe" }>["observation"],
): Outcome {
	switch (observation.tag) {
		// AMENDMENT-2026-12-11-ONCE-BY-SEQUENCE: each observation arrives once, so none is checked
		// for a repeat here.
		case "Unsolicited":
			return unsolicited(book, fact, step, observation);
		case "Main": {
			switch (observation.kind) {
				case "run_requested": {
					const input = book.inputs.get(observation.inputId);
					if (input === undefined)
						return noop("run.requested for an input never admitted");
					input.reservation ??= observation.runId;
					if (input.runId === undefined) {
						// J1 (AMENDMENT-2026-11-16): a steer reserves its own Run, pending behind an active one
						// until its host joins it; a start waits for the active Run's end.
						if (
							activeInputRun(book) !== undefined &&
							input.delivery !== "steer"
						)
							return noop("run.requested while another Run is active");
						// 3.4: the Run is reserved at main's run.requested, under main's runId.
						book.runs.push({
							runId: observation.runId,
							origin: "input",
							wakeLabels: [],
							inputs: [observation.inputId],
							phase: "Queued",
							asked: false,
							exec: newExec(0),
							noteInputId: observation.noteInputId,
						});
						input.runId = observation.runId;
						takeNote(book, observation);
					}
					const run = findRun(book, input.runId);
					if (run === undefined || run.phase === "Ended")
						return noop("run.requested for an ended Run (3.8)");
					// 4.8: a joined steer's own run is the steer's alone; a pending steer's is its Run's (J5).
					const joined =
						input.delivery === "steer" && run.inputs[0] !== observation.inputId;
					book.mainRuns.set(observation.runId, {
						runId: run.runId,
						open: true,
						...(joined ? { steer: true } : {}),
					});
					if (run.phase === "Queued") launch(book, fact, run);
					const send =
						deliverySends(book, run).find(
							(item) => item.effect.inputId === observation.inputId,
						) ??
						issue(
							book,
							// 3.9: a steer is delivered into a live query unless it opens the active Run.
							joined ||
								(input.delivery === "steer" && activeInputRun(book) !== run)
								? {
										kind: "steer",
										runId: run.runId,
										inputId: observation.inputId,
									}
								: {
										kind: "start",
										runId: run.runId,
										inputId: observation.inputId,
										mode: nextMode(book),
									},
							!observation.direct,
						);
					if (observation.direct) {
						// 3.13: a direct start is Main under its input's id, its token the runId (3.4).
						send.commandId ??= observation.inputId;
						transmit(book, send, observation.runId as SendToken);
					}
					return changed;
				}
				case "run_started": {
					const input = book.inputs.get(observation.inputId);
					const run = findRun(
						book,
						(
							book.mainRuns.get(observation.runId) ??
							book.mainRuns.get(observation.requestedRunId)
						)?.runId,
					);
					if (input === undefined || run === undefined)
						return noop("run.started for an unknown run");
					const pending = findRun(book, input.runId);
					if (pending === undefined || pending.phase === "Ended")
						return noop("run.started for a steer whose own Run is gone (J2)");
					// 3.9 (CONTRACT.md 148, 956): a run main observed for a native message names the Run it
					// started; J4 (AMENDMENT-2026-11-16): a pending steer's own run.started, or a join naming a
					// Run that already ended, starts the steer's own Run and maps the observed runId to it.
					const own = pending === run || run.phase === "Ended";
					const observed = !book.mainRuns.has(observation.runId);
					if (observed)
						book.mainRuns.set(observation.runId, {
							runId: own ? pending.runId : run.runId,
							open: true,
						});
					const steers = deliverySends(book, pending);
					if (
						steers[0]?.effect.kind !== "steer" ||
						(own && pending.exec.evidence)
					)
						return observed ? changed : noop();
					if (own) {
						pending.exec.evidence = true;
						return changed;
					}
					// J2, J5: evidence for a covered send changes no Run, its join included (2.3, 3.6).
					if (steers.some((send) => send.txs.some((tx) => tx.covered)))
						return noop("run.started for a covered steer (J2)");
					// J2: the join moves the steer and its sends into the open Run. Its pending Run never
					// started, so it leaves the book with no end, no Tombstone and no outcome.
					for (const send of runSends(book, pending)) {
						send.runId = run.runId;
						send.exec = run.exec.n;
					}
					book.runs.splice(book.runs.indexOf(pending), 1);
					for (const [runId, entry] of book.mainRuns)
						if (entry.runId === pending.runId)
							book.mainRuns.set(runId, {
								...entry,
								runId: run.runId,
								steer: true,
							});
					run.inputs.push(...pending.inputs);
					for (const inputId of pending.inputs) {
						const joined = book.inputs.get(inputId);
						if (joined !== undefined) joined.runId = run.runId;
					}
					return changed;
				}
				case "run_terminal": {
					const target = book.mainRuns.get(observation.runId);
					if (target === undefined)
						return noop("run_terminal for an unknown run");
					// 4.8 (CONTRACT.md 1864-1869), 4.3 (1521-1524): from 32.5 a joined steer has its own
					// transmissions and cap, so its unstarted run's end, a fresh-run retry's failed try or the
					// cap's error, is the steer's alone: its Run neither ends nor names that run again.
					if (target.steer) {
						book.mainRuns.delete(observation.runId);
						return changed;
					}
					target.open = false;
					const run = findRun(book, target.runId);
					if (run === undefined || run.phase === "Ended") return changed;
					// D59: main's terminal ends its Run's work as main, except an OpenCode abort or cancel_request
					// whose call has not returned: session-wide, its delivery unknown, it stays a fence member until
					// the call returns, a probe issued after it returns native_idle, or the stop's deadline step,
					// main's stop_unconfirmed terminal. The Run's end waits for none (CONTRACT.md 788-789, 797-799,
					// 3101-3106; a reading, reported as a gap). A runner's interrupt-timeout abandonment is its
					// Run's outcome, not its work's end: its starts and steers stay members until retirement
					// covers them (3113-3117). AMENDMENT-2026-11-16 E2, E4: with no runner host, a start or
					// steer that may still act (3.5) stays a member too, and a native_session probe can cover
					// it; the stop's deadline step still ends it (L6).
					const kept =
						!nativePolicies[book.provider].capabilities.runnerHost &&
						observation.code !== "stop_unconfirmed";
					let fenced = false;
					for (const send of runSends(book, run))
						for (const tx of send.txs)
							if (kept && delivers(send) && mayStillAct(book, send, tx)) {
								tx.mainEnded = true;
								fenced = true;
							} else if (
								(kept &&
									(send.effect.kind === "interrupt" ||
										send.effect.kind === "cancel_request") &&
									rules(book).fences(send.effect) &&
									tx.transport.tag === "Issued") ||
								(observation.code === "abandoned" && delivers(send))
							)
								tx.mainEnded = true;
							else tx.ended ??= "main";
					if (fenced && !nativeSessionProbing(book))
						probe(book, fact, step, run.runId, { tag: "native_session" });
					run.exec.fold.push({
						seq: book.seq,
						outcome: observation.outcome,
						code: observation.code,
						retryable: false,
					});
					run.exec.endEvidence = true;
					return changed;
				}
			}
			break;
		}
		case "Answer": {
			// D46 (CONTRACT.md 519-520): producibility is the kind's, so it precedes the token.
			if (
				(observation.kind === "command_lifecycle" ||
					observation.kind === "command_result" ||
					observation.kind === "turn_ended") &&
				!nativePolicies[book.provider].capabilities.commandReceipts
			)
				return rejected(`${observation.kind} is Claude's (3.4, 9, D46)`);
			if (
				observation.kind === "run_dispatched" &&
				!book.tokens.has(observation.token)
			)
				return dispatched(book, fact, observation.token, observation);
			// 3.4: a control's outcome names its transmission, which binds the token the host composed.
			if (
				observation.kind === "effect_outcome" &&
				observation.transmission !== undefined
			) {
				const named = observation.transmission;
				if (
					observation.outcome.tag === "delivery_unknown" ||
					observation.outcome.tag === "not_sent"
				)
					// 3.4 (CONTRACT.md 465-471, D48): main's gate precedes its claim.
					return rejected(
						`main writes no ${observation.outcome.tag} for a transmission (3.4)`,
					);
				const rows = book.sends.filter(
					(item) => !item.held && item.commandId === named.commandId,
				);
				if (named.transmission === 0) {
					// 3.4 (CONTRACT.md 474-477): n 0 ends the issue never transmitted, adding no chain.
					const issued = rows
						.filter((item) => item.txs.every((tx) => tx.token === undefined))
						.at(-1);
					if (issued === undefined) return noop("n 0 names no issue (3.4)");
					issued.txs.length = 0;
					return changed;
				}
				const row = rows.find((item) =>
					item.txs.some((tx) => tx.n === named.transmission),
				);
				const claim = row?.txs.find((tx) => tx.n === named.transmission);
				if (row === undefined || claim === undefined)
					return noop("unknown transmission (3.4)");
				if (claim.token === undefined && !book.tokens.has(observation.token)) {
					claim.token = observation.token;
					book.tokens.set(observation.token, {
						send: book.sends.indexOf(row),
						tx: row.txs.indexOf(claim),
					});
				} else if (claim.token !== observation.token)
					return rejected("a transmission names one token (3.4)");
			}
			const at = book.tokens.get(observation.token);
			const send = at === undefined ? undefined : book.sends[at.send];
			const tx = at === undefined ? undefined : send?.txs[at.tx];
			if (send === undefined || tx === undefined)
				return noop("unknown or never-issued token (3.4)");
			if (tx.n !== undefined && observation.kind !== "effect_outcome")
				// D61 (CONTRACT.md 489-494, 517-518): a control main issues is answered only by its outcome.
				return rejected(
					`${observation.kind} on a control main issues (3.4, D61)`,
				);
			if (
				observation.kind === "effect_outcome" &&
				(observation.transmission !== undefined) !== (tx.n !== undefined)
			)
				return rejected(
					"an effect_outcome names a transmission exactly for a control (3.4)",
				);
			const run = findRun(book, send.runId);
			const live =
				run !== undefined &&
				run.phase !== "Ended" &&
				send.exec === run.exec.n &&
				tx.ended === undefined;
			// The draft is discarded unless the merge changed it, so only folded answers stay.
			tx.answers.push(answerOf(observation));
			const outcome = merge(
				book,
				fact,
				{ send, tx, run, live, step },
				observation.kind,
				observation,
			);
			// 3.5, 9: a start's or steer's own work ends by its provider's work-ended column, except an
			// OpenCode one main's terminal left a fence member (AMENDMENT-2026-11-16 E3).
			if (
				delivers(send) &&
				!(tx.mainEnded && runEnd(book) === "query_ended") &&
				rules(book).workEnded(tx.answers)
			)
				tx.ended ??= "evidence";
			return outcome;
		}
	}
}

/**
 * D (F9): a reattach at its runner's latest label, the daemon restarted under a live process,
 * leaves that runner's Known list Unknown, so no off-list alarm runs before it lists or confirms.
 * Any other start at or below the runner's latest label is an older label's, and changes nothing.
 */
function reconnect(
	book: Book,
	settlement: Extract<
		Extract<LedgerCommand, { verb: "settle" }>["settlement"],
		{ kind: "process_started" }
	>,
	runner: LiveRunner,
): Outcome {
	if (
		!settlement.reattached ||
		settlement.label !== runner.latest ||
		!nativePolicies[book.provider].capabilities.backgroundTasks ||
		runner.tasks !== "Known"
	)
		return noop("an older label's process_started changes nothing (L1)");
	awaitList(book, runner);
	return changed;
}

/** F9: a runner's list is Unknown until it lists or confirms, and its off-list alarms wait. */
function awaitList(book: Book, runner: LiveRunner): void {
	runner.tasks = "Unknown";
	book.snapshotEntry++;
	openRetireGate(book);
}

/**
 * F9 (hyx7k.17): the daemon started, and the lists it holds predate it. A runner with an off-list
 * alarm waits as at a reattach, or for its retirement; no other deadline moves.
 */
function daemonStarted(book: Book): Outcome {
	const waiting = new Set(offListAlarms(book).map(({ runnerId }) => runnerId));
	if (waiting.size === 0) return noop("no off-list alarm waits (8.3)");
	for (const runnerId of waiting) {
		const runner = book.runners.get(runnerId);
		if (runner?.retired === false) awaitList(book, runner);
	}
	return changed;
}

/** 8.3 (hyx7k.8): the latest query is over, so nothing is left to list. False when told again. */
function queryOver(book: Book, runner: LiveRunner): boolean {
	const moved =
		!runner.over || runner.tasks === "Unknown" || runner.unnamed === true;
	runner.tasks = "Known";
	decideLostWork(book, runner);
	runner.unnamed = undefined;
	runner.over = true;
	return moved;
}

/**
 * 8.3 (hyx7k.8): a query's provider process is gone, and every run its runner has open with it. The
 * runner tells its facts in order, so they are that query's, whichever label the ledger holds. When
 * that is this one nothing is left to list, and its tasks are Known; after a reattach at a newer
 * label, that one's list is still awaited.
 */
function queryProcessEnded(
	book: Book,
	{ label, asked }: Extract<Settlement, { kind: "query_ended" }>,
	now: number,
): Outcome {
	const runner = book.runners.get(splitLabel(label).runnerId);
	if (runner === undefined || runner.latest === null || runner.retired)
		return noop("a query's end needs its live runner (L1)");
	let moved = raiseLabel(book, runner, label);
	const viewed = JSON.stringify(taskView(book));
	const cause = asked ? "Conduit ended the process" : "process ended";
	moved = endProcessRuns(book, label, cause, now) || moved;
	if (runner.latest === label) moved = queryOver(book, runner) || moved;
	if (JSON.stringify(taskView(book)) !== viewed) {
		book.snapshotEntry++;
		openRetireGate(book);
	}
	return moved ? changed : noop("a query's end told again (8.3)");
}

/**
 * L1: a runner retires (its process_lost, or another runner's process_started). A start that comes
 * first, and an event from before hyx7k.8, name no cause: a crash.
 */
function retire(
	book: Book,
	runnerId: string,
	now: number,
	cause: ProcessEndCause = "process ended",
): void {
	const runner = book.runners.get(runnerId);
	if (runner?.retired === false) {
		// L1 item 3, L5: retiring decides its latest label's lost work.
		decideLostWork(book, runner);
		endProcessRuns(book, runner.latest, cause, now);
	}
	// L1 (CONTRACT.md 349-350): retirement is final, a runner not yet started included.
	book.runners.set(runnerId, {
		latest: book.runners.get(runnerId)?.latest ?? null,
		retired: true,
	});
	if (book.current === runnerId) book.current = null;
	const addressed = (send: Send, tx: Tx) =>
		send.runnerId === runnerId || tx.runnerId === runnerId;
	// L1 item 1: retiring covers every send addressed to it and seals its transmissions.
	for (const send of book.sends) {
		for (const tx of send.txs)
			if (addressed(send, tx)) {
				seal(tx);
				tx.covered ??= "process_lost";
				tx.ended ??= "process_lost";
			}
		if (
			send.held &&
			send.txs.length === 0 &&
			send.runnerId === runnerId &&
			findRun(book, send.runId)?.phase !== "Ended"
		)
			// 3.6: retirement before any hold of its start leaves it never handed over.
			transmit(book, send, undefined).sealed = {
				value: "never",
				unconsumed: false,
			};
	}
	for (const run of book.runs)
		if (
			run.phase !== "Ended" &&
			run.exec.evidence &&
			runSends(book, run).some((send) =>
				send.txs.some((tx) => addressed(send, tx)),
			)
		)
			run.exec.endedBy ??= "process_lost";
	// L1 item 2: it ends its wake executions.
	for (const wake of book.wakes)
		if (splitLabel(wake.label).runnerId === runnerId)
			wake.ended ??= "process_lost";
	// 3.10: retirement resolves its labels' interactions.
	for (const interaction of book.interactions)
		if (splitLabel(interaction.label).runnerId === runnerId)
			interaction.resolved = true;
}

/** 8.2: records a server seen on its port, or nothing when that changes nothing. */
function seeServer(
	book: Book,
	settlement: Extract<
		Extract<LedgerCommand, { verb: "settle" }>["settlement"],
		{ kind: "server_seen" }
	>,
): Outcome {
	const { server } = settlement;
	const entry = book.servers.get(server.port);
	// 8.2: a declared entry keeps its source and role against later detection of its own
	// ServerKey; a new ServerKey on the port starts as its observation says.
	const kept =
		entry !== undefined &&
		sameServer(entry.key, server) &&
		entry.source === "declared" &&
		settlement.source === "detected"
			? entry
			: undefined;
	const { source, role } = kept ?? {
		source: settlement.source,
		role: settlement.role ?? "serving",
	};
	const next: Server = {
		key: server,
		command: settlement.command,
		cwd: settlement.cwd,
		...(settlement.taskKey === undefined
			? {}
			: { taskKey: settlement.taskKey }),
		source,
		role,
	};
	if (JSON.stringify(entry) === JSON.stringify(next))
		return noop("server unchanged");
	book.servers.set(server.port, next);
	return changed;
}

function settle(
	book: Book,
	fact: Fact,
	step: Step,
	settlement: Extract<LedgerCommand, { verb: "settle" }>["settlement"],
): Outcome {
	switch (settlement.kind) {
		case "server_gone": {
			const entry = book.servers.get(settlement.server.port);
			if (entry === undefined || !sameServer(entry.key, settlement.server))
				return noop("server_gone names another ServerKey (8.2)");
			book.servers.delete(settlement.server.port);
			return changed;
		}
		case "server_seen":
			return seeServer(book, settlement);
		case "daemon_started":
			return daemonStarted(book);
		case "alarm_fired": {
			// 3.7: every deadline an alarm recorded after it opened reaches fires once, in order.
			const due = deadlines(book).filter(
				(item) => item.at <= fact.now && item.opened < book.entry,
			);
			for (const item of due) item.fire(fact, step, settlement.reading);
			return due.length > 0 ? changed : noop("nothing due");
		}
		case "hold_exhausted": {
			const send = book.sends
				.filter((item) => item.held && item.commandId === settlement.commandId)
				.at(-1);
			if (send === undefined) return noop("unknown commandId (3.4)");
			// 4.3: the hold's budget is spent; it fails its input with provider_send_attempts_exhausted.
			send.exhausted = true;
			for (const tx of send.txs) seal(tx);
			const latest = send.txs.at(-1);
			if (latest !== undefined) failInput(book, send, latest);
			return changed;
		}
		case "unheld_outcome": {
			const run = findRun(book, book.mainRuns.get(settlement.runId)?.runId);
			if (run === undefined) return noop("unknown token (3.4)");
			if (run.phase === "Ended")
				return noop("late evidence for an Ended Run (3.8)");
			const sends = deliverySends(book, run).filter((item) => item.held);
			let send =
				sends
					.filter((item) => item.commandId === settlement.commandId)
					.at(-1) ?? sends.find((item) => item.commandId === undefined);
			if (send === undefined) return noop("unknown token (3.4)");
			// D50 (CONTRACT.md 674-676, F58 3322-3329): an unlaunched Run's next unheld try is main's
			// relaunch under the same commandId, a new execution's transmission, not the dropped one's.
			if (run.phase === "Queued") {
				const { effect } = send;
				launch(book, fact, run);
				send = issue(
					book,
					effect.kind === "start"
						? { ...effect, mode: nextMode(book) }
						: effect,
					true,
				);
			}
			send.commandId ??= settlement.commandId;
			const tx = transmit(book, send, undefined);
			effectOutcome(book, fact, send, tx, settlement.outcome);
			tx.notSent ||= settlement.outcome.tag === "not_sent";
			return changed;
		}
		case "process_started": {
			const { runnerId, querySeq } = splitLabel(settlement.label);
			const prior = book.runners.get(runnerId);
			// L1 (CONTRACT.md 349-350, 6.1): retirement is final and runnerIds are never reused.
			if (prior?.retired === true)
				return noop("a retired runner's process_started changes nothing (L1)");
			// L1: a live runner's start at or below its latest querySeq is an older label.
			if (
				prior !== undefined &&
				book.current === runnerId &&
				querySeq <= splitLabel(prior.latest).querySeq
			)
				return reconnect(book, settlement, prior);
			// L5, D44: the runner's previous label becomes older, so its scope ends.
			if (prior !== undefined && prior.latest !== settlement.label)
				decideLostWork(book, prior);
			// L1 totality (CONTRACT.md 346-349): another runner's process_started is the process_lost
			// of every other runner, started or only named by a run.dispatched.
			for (const other of new Set([
				...book.runners.keys(),
				...book.sends.flatMap((send) => [
					send.runnerId,
					...send.txs.map((tx) => tx.runnerId),
				]),
			]))
				if (
					other !== null &&
					other !== runnerId &&
					book.runners.get(other)?.retired !== true
				)
					retire(book, other, fact.now);
			// 8.3: a fresh launch has no tasks; a reattach's are unknown until it lists or confirms them.
			book.runners.set(runnerId, {
				latest: settlement.label,
				retired: false,
				tasks: startingTasks(book, !settlement.reattached),
			});
			book.current = runnerId;
			book.snapshotEntry++;
			openRetireGate(book);
			// L2: a pending send resolves, once, to the next process_started's runner; a
			// run_dispatched naming a runner not yet started fixes its label here.
			for (const send of book.sends)
				if (
					(send.runnerId === null && !send.dropped) ||
					(send.runnerId === runnerId && send.label === null)
				) {
					for (const tx of send.txs)
						if (tx.runnerId === send.runnerId && tx.label === null) {
							tx.runnerId = runnerId;
							tx.label = settlement.label;
						}
					send.runnerId = runnerId;
					send.label = settlement.label;
				}
			return changed;
		}
		case "process_lost": {
			const key = `${settlement.runnerId}\u0000${settlement.retiredAt}`;
			if (book.retirements.has(key))
				return noop("process_lost already folded (6.5)");
			book.retirements.add(key);
			retire(book, settlement.runnerId, fact.now, settlement.cause);
			return changed;
		}
		case "query_ended":
			return queryProcessEnded(book, settlement, fact.now);
		case "session_ended": {
			// L5, 8.4 (CONTRACT.md 2884-2885): session_ended ends the latest label's scope.
			// 3.4: the native session ends at this fact and covers every send issued before it.
			const moved = sessionEnd(book, book.seq, fact.now);
			const runner = currentRunner(book);
			const decided = book.lostDecided.size;
			if (runner?.retired === false) decideLostWork(book, runner);
			return moved || book.lostDecided.size !== decided
				? changed
				: noop("the native session already ended");
		}
	}
}

/** 8.4: an end_session row under its own Control, addressed as L2 says (case 2 or 3). */
const endSession = (book: Book, run: Run | undefined, commandId: string) =>
	issueControl(
		book,
		{
			kind: "end_session",
			runId: run?.runId ?? null,
			label: addressAt(book, run).label,
		},
		commandId,
	);
/**
 * 8.4 (L3): tasks turning live or unknown under an interrupted Run open its retire gate. Gap
 * (CONTRACT.md 2870): the gate guards the step past the deadline, so a task that starts after the
 * Stop opens it at that snapshot, as the Stop would have; a confirmed gate may open again.
 */
function openRetireGate(book: Book) {
	const run = activeRun(book);
	if (
		run?.phase === "Interrupting" &&
		run.by !== "end" &&
		book.retireConfirmed?.runId !== run.runId &&
		taskView(book).tag !== "none"
	)
		book.confirm ??= { step: "retire", runId: run.runId };
}

/**
 * 8.4 (L3): the end_session step waits on the confirm gate with tasks live or unknown. A step the
 * user confirmed goes unasked while its entry is the latest snapshot (2880 "a confirm must match").
 */
function gateEndSession(
	book: Book,
	run: Run | undefined,
	commandId: string,
	confirmed?: number,
) {
	// 2893-2897: U2's close continues the retire step its confirm released, which matched the latest
	// snapshot when given (2873), so a repeat snapshot since does not ask twice.
	const retired = book.retireConfirmed;
	const continues = confirmed !== undefined && confirmed === retired?.entry;
	if (continues) retired.entry = undefined;
	if (
		taskView(book).tag === "none" ||
		confirmed === book.snapshotEntry ||
		continues
	)
		endSession(book, run, commandId);
	else book.confirm = { step: "end_session", runId: run?.runId, commandId };
}

/** 3.6, 5.1, L6: a Stop, Run now or end commit asks the active Run and opens or joins the stop deadline. */
function commit(
	book: Book,
	fact: Fact,
	step: Step,
	by: InterruptBy,
	deadlineAt: number | null,
	commandId: string,
	confirmed?: number,
): Outcome {
	const run = activeRun(book);
	// 3.10: a Pending interaction on a label with work is resolved at the commit, unless its answer may act.
	const labels = new Set([
		...book.wakes.flatMap((wake) =>
			wake.ended === undefined ? [wake.label] : [],
		),
		...book.sends.flatMap((send) =>
			rules(book).fences(send.effect)
				? send.txs.flatMap((tx) =>
						tx.label !== null && mayStillAct(book, send, tx) ? [tx.label] : [],
					)
				: [],
		),
	]);
	for (const interaction of book.interactions)
		if (
			!interaction.resolved &&
			labels.has(interaction.label) &&
			!delivering(book, interaction)
		)
			interaction.resolved = true;
	if (run !== undefined) {
		run.asked = true;
		if (run.phase !== "Queued") {
			run.phase = "Interrupting";
			run.by = by;
		}
	}
	// 5.1: a Run nothing of which may act ends at once with no effect; with neither it nor label
	// work, Stop issues nothing.
	const acting =
		run !== undefined && run.phase !== "Queued" && !nothingMayAct(book, run);
	// 8.4: an end's Stop row is its end_session, not an interrupt.
	if (by === "end") gateEndSession(book, run, commandId, confirmed);
	else if (acting || labelWorkOutstanding(book)) {
		const runId = acting ? (run?.runId ?? null) : null;
		issueControl(
			book,
			{
				kind: "interrupt",
				runId,
				runIds: [...book.mainRuns.entries()]
					.filter(([, main]) => main.open && main.runId === run?.runId)
					.map(([id]) => id),
			},
			commandId,
		);
		if (!nativePolicies[book.provider].capabilities.runnerHost) {
			// 5.1 OpenCode Stop: the Stop issues cancel_request and a native_session probe together,
			// the probe's deadline running from that issue (3.7).
			issueTokened(book, step, { kind: "cancel_request", runId });
			probe(book, fact, step, runId, { tag: "native_session" });
		}
	}
	// 8.4 (L3): an interrupted Run's retire step waits on the gate with tasks live or unknown.
	// Gap (CONTRACT.md 2870): the contract gates the step past the stop's deadline, which for a
	// runner host is main's (U2), not the ledger's; the gate opens at the commit as the oracle's
	// does, and a Run-less Stop of label work alone opens none, as the oracle.
	if (
		by !== "end" &&
		run?.phase === "Interrupting" &&
		book.retireConfirmed?.runId !== run.runId &&
		taskView(book).tag !== "none"
	)
		book.confirm ??= { step: "retire", runId: run.runId };
	if (deadlineAt === null) return changed;
	// L6: add the label work with no open main run to the one ledger stop deadline.
	const hasOpenMain = (runId: string | null) =>
		[...book.mainRuns.values()].some(
			(main) => main.open && main.runId === runId,
		);
	const items: StopItem[] = [
		...book.wakes.flatMap((wake, index): StopItem[] =>
			wake.ended === undefined ? [{ wake: index }] : [],
		),
		...book.sends.flatMap((send, index) =>
			rules(book).fences(send.effect) && !hasOpenMain(send.runId)
				? send.txs.flatMap((tx, txIndex): StopItem[] =>
						mayStillAct(book, send, tx) ? [{ send: index, tx: txIndex }] : [],
					)
				: [],
		),
	];
	if (items.length === 0) return changed;
	const stop = book.stop;
	book.stop =
		stop === undefined || !stopOpen(book)
			? { at: deadlineAt, opened: book.entry, items }
			: {
					...stop,
					items: [
						...stop.items,
						...items.filter(
							(item) =>
								!stop.items.some(
									(old) => JSON.stringify(old) === JSON.stringify(item),
								),
						),
					],
				};
	return changed;
}

/** 8.4 (hyx7k.7): each open run a Stop names is Stopping until the provider's word or `deadlineAt`. */
function stopRuns(
	book: Book,
	step: Step,
	tasks: "all" | readonly TaskKey[],
	deadlineAt: number,
): Outcome {
	const keys = stopTaskKeys(
		{ tasks: taskView(book), ...taskRunsView(book) },
		tasks,
	);
	if (keys === "not_live") return rejected("no live task named (8.4)");
	if (typeof keys === "string")
		return rejected(`stop_tasks with tasks ${keys} (8.4)`);
	if (keys.length === 0) return noop("what it names is stopping already (8.4)");
	for (const key of keys) {
		const run = heldRun(book, key);
		if (run?.state !== "Open") continue;
		run.state = "Stopping";
		run.checking = undefined;
		run.stopBy = { at: deadlineAt, opened: book.entry };
		issueTokened(book, step, { kind: "stop_task", key });
	}
	return changed;
}

function control(
	book: Book,
	fact: Fact,
	step: Step,
	command: Extract<LedgerCommand, { verb: "control" }>["control"],
): Outcome {
	switch (command.kind) {
		case "stop":
		case "run_now":
			// D58: a Run now's input is main's inbox's until its handoff; the ledger reads the commit.
			return commit(
				book,
				fact,
				step,
				command.kind,
				command.deadlineAt,
				command.commandId,
			);
		case "end": {
			// 8.4 (CONTRACT.md 2889-2898): with deadlineAt, main commits the Stop as this end_session;
			// a later one (deadlineAt null) or one with no Run joins no deadline.
			const run = activeRun(book);
			if (run !== undefined && command.deadlineAt !== null)
				return commit(
					book,
					fact,
					step,
					"end",
					command.deadlineAt,
					command.commandId,
					command.confirmed,
				);
			gateEndSession(book, run, command.commandId, command.confirmed);
			return changed;
		}
		case "answer": {
			const interaction = interactionOf(book, command.interactionId);
			if (interaction === undefined)
				return rejected("no such interaction (3.10)");
			if (interaction.resolved)
				return noop("interaction already resolved (3.10)");
			if (delivering(book, interaction))
				return noop("answered once: the first answer wins (3.10)");
			// 3.10: the first answer decision wins; a retry redelivers it under the new commandId.
			deliverAnswer(book, interaction, command.answer, command.commandId);
			return changed;
		}
		case "stop_tasks":
			return stopRuns(book, step, command.tasks, command.deadlineAt);
		case "confirm_escalation": {
			// 8.4, D45: a confirm answers only the gate's current snapshot; its end_session step
			// issues at the confirm, addressed then (L2).
			const gate = book.confirm;
			if (gate === undefined) return rejected("no pending confirm (8.4)");
			if (command.snapshotEntry !== book.snapshotEntry)
				return rejected("stale confirm (8.4)");
			book.confirm = undefined;
			if (gate.step === "retire")
				book.retireConfirmed = {
					runId: gate.runId,
					entry: command.snapshotEntry,
				};
			if (gate.step === "end_session" && gate.commandId !== undefined)
				endSession(book, findRun(book, gate.runId), gate.commandId);
			return changed;
		}
		case "dismiss_escalation": {
			// Gap: 8.4 (2870-2899) gives the gate no cancel. Nearest reading: a held end_session step
			// waits for its send, so a withdrawn send drops its step; the process and tasks stay.
			if (
				book.confirm?.step !== "end_session" ||
				book.confirm.commandId !== command.commandId
			)
				return noop();
			book.confirm = undefined;
			return changed;
		}
		case "native_command": {
			if (
				book.nativeCommands.some((item) => item.commandId === command.commandId)
			)
				return rejected("native command already issued (8.5)");
			// 8.5 (L4, D60): a session send main issues, live and shown in the decision that folds it;
			// its deadline starts at issue.
			const send = issueControl(
				book,
				{
					kind: "send_native_command",
					commandId: command.commandId,
					text: command.text,
				},
				command.commandId,
			);
			book.nativeCommands.push({
				commandId: command.commandId,
				send: book.sends.indexOf(send),
				state: "Sent",
				remaining: fact.policy.nativeCommandMs,
				deadline: {
					at: fact.now + fact.policy.nativeCommandMs,
					opened: book.entry,
				},
			});
			return changed;
		}
	}
}

/** 8.4 (hyx7k.9): the ended Run's agent never had the Restart Note it took. */
const noteUnread = (book: Book, run: Run) =>
	run.phase === "Ended" && !startTries(book, run).some(handedOver);

/** Every Restart Note's input that no agent had. */
function unreadNotes(book: Book): Pick<LedgerView, "unreadNotes"> {
	const unread = book.runs.flatMap((run) =>
		run.noteInputId !== undefined && noteUnread(book, run)
			? [run.noteInputId]
			: [],
	);
	return unread.length === 0 ? {} : { unreadNotes: unread };
}

/** The Restart Note's input that went to the agent with this one; a joined steer came after it. */
const noteWith = (book: Book, run: Run | undefined, inputId: string) =>
	run?.noteInputId !== undefined &&
	run.inputs[0] === inputId &&
	!noteUnread(book, run)
		? { noteInputId: run.noteInputId }
		: undefined;

/** Applies one entry to a draft; the caller discards the draft unless it changed. */
function apply(book: Book, entry: Entry, step: Step): Outcome {
	switch (entry.kind) {
		case "end": {
			const run = findRun(book, entry.runId);
			if (run === undefined || run.phase === "Ended")
				return rejected(`a second terminal for Run ${entry.runId} (3.2)`);
			run.phase = "Ended";
			run.retryAt = undefined;
			run.exec.settle = undefined;
			run.ended = { outcome: entry.outcome, reason: entry.reason };
			// D43: the gate drops with its Run; an end's end_session step outlives it (2897 "`end` then
			// continues to its end_session step").
			if (
				book.confirm?.runId === entry.runId &&
				book.confirm.step !== "end_session"
			)
				book.confirm = undefined;
			return changed;
		}
		case "release": {
			const gate = book.confirm;
			if (gate === undefined || taskView(book).tag !== "none")
				return rejected("a release with no gate to release (8.4)");
			book.confirm = undefined;
			// 8.4: the end_session step issues at its release, addressed then (L2).
			if (gate.step === "end_session" && gate.commandId !== undefined)
				endSession(book, findRun(book, gate.runId), gate.commandId);
			return changed;
		}
		case "unlaunch": {
			const run = findRun(book, entry.runId);
			if (run?.phase !== "Launched" || !notYetDelivered(book, run))
				return rejected(`an unlaunch of a delivered Run ${entry.runId} (3.6)`);
			// 3.6 D50: back to Queued; the execution's sends are dropped and resolve no further (L2).
			const txs = deliverySends(book, run).flatMap((send) => send.txs);
			for (const tx of txs) tx.ended ??= "dropped";
			for (const send of runSends(book, run)) send.dropped = true;
			run.retryAt = txs.at(-1)?.retryAt;
			run.phase = "Queued";
			if (txs.some((tx) => tx.resumeRejected)) book.freshSince = book.seq;
			return changed;
		}
		case "fact": {
			book.entry++;
			const command = entry.command;
			const waited = awaitingUser(book);
			if (command.verb === "admit") {
				const prior = book.inputs.get(command.inputId);
				if (
					prior?.runId !== undefined &&
					findRun(book, prior.runId)?.phase !== "Ended"
				)
					return rejected("input already admitted to an active Run");
				// D58, 3.4: main's handoff; main's run.requested reserves the Run.
				// J1 (AMENDMENT-2026-11-16): admission never joins.
				book.inputs.set(command.inputId, { delivery: command.delivery });
				return changed;
			}
			const outcome = dispatch(book, entry, step, command);
			if (outcome.tag === "Changed") {
				endOrphans(book, entry.now);
				oweNativeSessionProbe(book, entry, step);
				restartSilence(book, entry, waited);
			}
			return outcome;
		}
	}
}

/** A command past admission, to the transition that decides it. */
function dispatch(
	book: Book,
	entry: Fact,
	step: Step,
	command: Exclude<LedgerCommand, { readonly verb: "admit" }>,
): Outcome {
	switch (command.verb) {
		case "observe":
			return observe(book, entry, step, command.observation);
		case "control":
			return control(book, entry, step, command.control);
		case "activity":
			return withdrawNotices(book, step, command);
		case "settle":
			return settle(book, entry, step, command.settlement);
	}
}

type Recorded =
	| { readonly tag: "Recorded"; readonly book: Book }
	| { readonly tag: "Unchanged"; readonly diagnostic?: string | undefined }
	| { readonly tag: "Rejected"; readonly diagnostic: string };

/**
 * A deep copy of the book's plain data that keeps shared references shared, as
 * structuredClone does but nearly twice as fast.
 */
function copyBook<T>(value: T, seen = new Map<object, unknown>()): T {
	if (typeof value !== "object" || value === null) return value;
	if (seen.has(value)) return seen.get(value) as T;
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		seen.set(value, out);
		for (const item of value) out.push(copyBook(item, seen));
		return out as T;
	}
	if (value instanceof Map) {
		const out = new Map<unknown, unknown>();
		seen.set(value, out);
		for (const [key, item] of value)
			out.set(copyBook(key, seen), copyBook(item, seen));
		return out as T;
	}
	if (value instanceof Set) {
		const out = new Set<unknown>();
		seen.set(value, out);
		for (const item of value) out.add(copyBook(item, seen));
		return out as T;
	}
	const out: Record<string, unknown> = {};
	seen.set(value, out);
	for (const [key, item] of Object.entries(value))
		out[key] = copyBook(item, seen);
	return out as T;
}

function record(book: Book, entry: Entry, step: Step): Recorded {
	const draft = copyBook(book);
	const outcome = apply(draft, entry, step);
	switch (outcome.tag) {
		case "Changed":
			return { tag: "Recorded", book: draft };
		case "Noop":
			return { tag: "Unchanged", diagnostic: outcome.diagnostic };
		case "Rejected":
			return outcome;
	}
}

// ---------------------------------------------------------------------------------------------
// The public seam (3.1).

/** An answer as its send stores it: only its Evidence, since a record holds no other key. */
const answerOf = Schema.decodeSync(EvidenceSchema);

const bookOf = (state: SessionLedgerState) => state as unknown as Book;
const stateOf = (book: Book) => book as unknown as SessionLedgerState;

export function initialSessionLedgerState(
	sessionId: string,
	provider: ProviderKind,
): SessionLedgerState {
	return stateOf({
		sessionId,
		provider,
		entry: 0,
		seq: 0,
		runs: [],
		inputs: new Map(),
		sends: [],
		tokens: new Map(),
		mainRuns: new Map(),
		freshSince: -1,
		coveredBefore: -1,
		runners: new Map(),
		current: null,
		retirements: new Set(),
		interactions: [],
		wakes: [],
		nativeCommands: [],
		lostWork: [],
		lostDecided: new Set(),
		snapshotEntry: 0,
		servers: new Map(),
		taskRuns: [],
	});
}

/** Fixpoint bound for reconcile (3.2). */
const reconcileBound = 64;

/**
 * LedgerEvent is one decision's changed records (AMENDMENT-2026-12-09-DECIDED-RECORDS, 3.2):
 * decide runs every rule on a copy of the Book and returns what differs.
 */
interface Decided {
	readonly changes: readonly Change[];
}

export function decide(
	state: SessionLedgerState,
	command: LedgerCommand,
	ctx: DecideContext,
): Decision<LedgerEvent> {
	const book = bookOf(state);
	const step: Step = {
		newId: ctx.newId,
		effects: [],
		delisted: [],
		silences: [],
		withdrawn: [],
		sequence: ctx.sequence,
	};
	const fact: Entry = {
		kind: "fact",
		command,
		now: ctx.now,
		policy: ctx.policy,
	};
	const recorded = record(book, fact, step);
	if (recorded.tag === "Rejected") return recorded;
	const alarm = (at: number | undefined) =>
		at === undefined ? {} : { alarmAt: at };
	if (recorded.tag === "Unchanged")
		return {
			tag: "Accepted",
			events: [],
			effects: [],
			ended: [],
			delisted: [],
			lost: [],
			silences: [],
			withdrawn: [],
			...alarm(read(book).alarmAt),
			...(recorded.diagnostic === undefined
				? {}
				: { diagnostic: recorded.diagnostic }),
		};
	const entries: Entry[] = [fact];
	let current = recorded.book;
	for (
		let next = reconcile(read(current));
		next !== undefined;
		next = reconcile(read(current))
	) {
		if (entries.length > reconcileBound)
			return {
				tag: "Rejected",
				diagnostic: `reconcile found no fixpoint within ${reconcileBound} steps (3.2)`,
			};
		const decided = record(current, next, step);
		if (decided.tag !== "Recorded")
			return {
				tag: "Rejected",
				diagnostic: `reconcile made an illegal decision: ${decided.diagnostic ?? next.kind}`,
			};
		entries.push(next);
		current = decided.book;
	}
	const event: Decided = { changes: diffBook(book, current) };
	return {
		tag: "Accepted",
		events: [event as unknown as LedgerEvent],
		effects: step.effects,
		ended: entries.flatMap((entry): RunEnded[] => {
			if (entry.kind !== "end") return [];
			const { runId, outcome, reason } = entry;
			return [{ runId, outcome, reason }];
		}),
		delisted: step.delisted,
		// L5: every label this decision first decided, whatever the provider's capabilities.
		lost: [...current.lostDecided]
			.filter((label) => !book.lostDecided.has(label))
			.map((label) => ({
				label,
				runs: labelRuns(current, label).map(({ runId }) => runId),
			})),
		silences: step.silences,
		withdrawn: step.withdrawn,
		...alarm(read(current).alarmAt),
	};
}

/** The records an event changes: the store's reading of it (only the decider and the store see records). */
export const eventChanges = (event: LedgerEvent): readonly Change[] =>
	(event as unknown as Decided).changes;
/** The event that writes these records: how the store loads a session's records into its state. */
export const recordsEvent = (changes: readonly Change[]): LedgerEvent => {
	const event: Decided = { changes };
	return event as unknown as LedgerEvent;
};

/** The event that moves one state to another: a correction's (only the conversion makes one). */
export const correctionTo = (
	from: SessionLedgerState,
	to: SessionLedgerState,
): LedgerEvent => recordsEvent(diffBook(bookOf(from), bookOf(to)));

/** evolve writes a decision's records into the state; it holds no rule. */
export function evolve(
	state: SessionLedgerState,
	event: LedgerEvent,
): SessionLedgerState {
	return stateOf(
		applyChanges(bookOf(state), (event as unknown as Decided).changes),
	);
}

/** A legacy entry's step: a fact replays the ids it stored. */
const legacyStep = (entry: Entry): Step => {
	const ids = entry.kind === "fact" ? [...(entry.ids ?? [])] : [];
	return {
		newId: () => ids.shift() ?? "",
		effects: [],
		delisted: [],
		silences: [],
		withdrawn: [],
		// The legacy log predates silence notices.
		sequence: 0,
	};
};

/**
 * The legacy fold (AMENDMENT-2026-12-09-DECIDED-RECORDS, "Conversion"): today's rules over a log of
 * the commands the ledger stored before it stored decisions. Only the conversion calls it; it stays
 * while a store may not yet have converted. A copy per entry made it quadratic, so it keeps one draft.
 */
export function foldLegacyLog(
	state: SessionLedgerState,
	entries: readonly unknown[],
): SessionLedgerState {
	if (entries.length === 0) return state;
	let clean = state;
	let cleanEnd = 0;
	let draft = copyBook(bookOf(state));
	for (const [index, stored] of entries.entries()) {
		if (
			apply(draft, stored as Entry, legacyStep(stored as Entry)).tag ===
			"Changed"
		)
			continue;
		// Every stored entry was recorded. One this decider no longer records may have half-applied
		// the draft, so rebuild it from the entries before this one and skip it whole.
		clean = foldLegacyLog(clean, entries.slice(cleanEnd, index));
		cleanEnd = index + 1;
		draft = copyBook(bookOf(clean));
	}
	return stateOf(draft);
}

function inputState(book: Book, run: Run, inputId: string): InputState {
	const failed = book.inputs.get(inputId)?.failed;
	if (failed !== undefined) return { tag: "Failed", reason: failed };
	// 3.6 D50 (CONTRACT.md 671-672): a dropped send's late acceptance or start changes nothing.
	const txs = deliverySends(book, run)
		.filter((send) => send.effect.inputId === inputId && !send.dropped)
		.flatMap((send) => send.txs);
	const accepted = txs.find((tx) => tx.consumption.tag === "Accepted");
	if (accepted !== undefined)
		return accepted.nativeMessageId === undefined
			? { tag: "Accepted" }
			: { tag: "Accepted", nativeMessageId: accepted.nativeMessageId };
	// 3.7: an unknown delivery nothing answered stays unknown until a probe or receipt settles it.
	if (
		txs.some(
			(tx) => tx.transport.tag === "Unknown" && tx.consumption.tag === "None",
		)
	)
		return { tag: "Delivered", certainty: "unknown" };
	const latest = txs.at(-1);
	// A latest try not consumed waits as Queued (3.9).
	if (
		latest === undefined ||
		latest.notSent ||
		latest.unheld ||
		latest.consumption.tag === "NotConsumed"
	)
		return { tag: "Queued" };
	if (latest.consumption.tag === "Observed" || latest.transport.tag === "Sent")
		return { tag: "Delivered", certainty: "sent" };
	if (latest.transport.tag === "Unknown")
		return { tag: "Delivered", certainty: "unknown" };
	return latest.transport.tag === "Issued"
		? { tag: "Dispatching" }
		: { tag: "Queued" };
}

function activeView(book: Book, run: Run): ActiveRunView {
	const head = {
		runId: run.runId,
		inputs: run.inputs.map((inputId) => ({
			inputId,
			state: inputState(book, run, inputId),
		})),
		...(run.origin === "input"
			? { origin: "input" as const }
			: run.wakeTask === undefined
				? { origin: "wake" as const }
				: { origin: "wake" as const, wakeTask: run.wakeTask }),
	};
	// L6: the stop deadline shows on a Queued Run with label work, else on the Run its items name.
	// Gap (CONTRACT.md 787-794, 2837-2850): following the oracle, a Claude wake Run shows none.
	const stop = book.stop;
	const deadline =
		stop !== undefined &&
		stopOpen(book) &&
		!(
			run.origin === "wake" &&
			nativePolicies[book.provider].capabilities.commandReceipts
		) &&
		(run.phase === "Queued"
			? labelWorkOutstanding(book)
			: stop.items.some((item) =>
					"wake" in item
						? book.wakes[item.wake]?.runId === run.runId
						: book.sends[item.send]?.runId === run.runId,
				))
			? { deadline: { owner: "Stop" as const, at: stop.at } }
			: {};
	if (run.phase === "Queued")
		return {
			...head,
			tag: "Queued",
			...deadline,
			...(run.retryAt === undefined ? {} : { retryAt: run.retryAt }),
		};
	if (run.phase === "Interrupting")
		return { ...head, tag: "Interrupting", by: run.by ?? "stop", ...deadline };
	return run.exec.settle === undefined
		? { ...head, tag: run.exec.evidence ? "Running" : "Starting", ...deadline }
		: {
				...head,
				tag: "Settling",
				deadline: { owner: "Run", runId: run.runId, at: run.exec.settle.at },
			};
}

/** The earliest deadline (3.7): the alarm decide hands the store's index row for this state. */
export const ledgerAlarmAt = (state: SessionLedgerState) =>
	read(bookOf(state)).alarmAt;

/** D64: a Launched Run has a notice outstanding, so the arm folds activity to withdraw it. */
export const ledgerNoticed = (state: SessionLedgerState) =>
	bookOf(state).runs.some(
		(run) => run.phase === "Launched" && !!run.exec.silence?.notices?.length,
	);

/** 8.3: whether an open run may be gone: a list omits it, or its runner has not listed yet. */
const isChecking = (book: Book, run: TaskRun) =>
	run.state === "Open" &&
	(run.checking !== undefined || !listKnown(book, run.runnerId));

const viewStates = {
	Open: "open",
	Stopping: "stopping",
	Ended: "ended",
} as const;
function taskRunView(book: Book, run: TaskRun): LedgerTaskRun {
	const note = restartNote(book, run);
	return {
		key: run.key,
		...(run.parent === undefined ? {} : { parent: run.parent }),
		...(run.toolCallId === undefined ? {} : { toolCallId: run.toolCallId }),
		...(run.cwd === undefined ? {} : { cwd: run.cwd }),
		taskType: run.taskType,
		kind: ledgerTask({
			key: run.key,
			taskType: run.taskType,
			description: run.description,
			ambient: run.ambient,
		}).kind,
		description: run.description,
		state: viewStates[run.state],
		checking: isChecking(book, run),
		paused: run.pausedAt !== undefined,
		pausedMs: run.pausedMs ?? 0,
		...(run.pausedAt === undefined ? {} : { pausedAt: run.pausedAt }),
		backgrounded: run.backgrounded,
		ambient: run.ambient,
		...(run.outcome === undefined ? {} : { outcome: run.outcome }),
		...(run.reason === undefined ? {} : { reason: run.reason }),
		...(note && { restartNote: note }),
		openedAt: run.openedAt,
	};
}

/** 8.3: the view names Task Runs once the ledger holds one. */
const taskRunsView = (book: Book) =>
	book.taskRuns.length === 0
		? {}
		: { taskRuns: book.taskRuns.map((run) => taskRunView(book, run)) };

/** 8.7: a task's latest run, which a server writing to its output file links to. */
export const latestTaskRun = (
	state: SessionLedgerState,
	taskId: string,
): TaskKey | undefined => {
	const book = bookOf(state);
	return latestOf(
		book,
		book.taskRuns.filter((run) => run.key.taskId === taskId),
	)?.key;
};

/**
 * 8.4 (hyx7k.7): a stop_task names its task by id alone, to whichever runner serves the session when
 * it is sent. So it goes only while that id names its run there: a runner that replaced the run's own
 * may use the id for another (Codex's are process ids), as its own may later. Nor does it go once a
 * report has ended the run. One lost unconfirmed may still be running: a daemon that starts after its
 * deadline sends the Stop still.
 */
export function stopStillWanted(
	state: SessionLedgerState,
	key: TaskKey,
): boolean {
	const book = bookOf(state);
	const run =
		book.current === null
			? undefined
			: namedRun(book, book.current, { taskId: key.taskId });
	return (
		run !== undefined &&
		sameKey(run.key, key) &&
		(run.state !== "Ended" || run.reason === "stop unconfirmed")
	);
}

export function viewLedger(state: SessionLedgerState): LedgerView {
	const book = bookOf(state);
	const run = activeRun(book);
	const live = book.sends.flatMap((send): IssuedEffect[] => {
		const effect = send.effect;
		if (effect.kind === "probe") return [];
		const acting = send.txs.filter((tx) => mayStillAct(book, send, tx));
		// 3.13: decide's own effects are Tokened per transmission; every effect main issues is Main.
		if (effect.kind === "cancel_request" || effect.kind === "stop_task")
			return acting.flatMap((tx): IssuedEffect[] =>
				tx.token === undefined
					? []
					: [{ tag: "Tokened", token: tx.token, effect }],
			);
		return acting.length > 0 && send.commandId !== undefined
			? [{ tag: "Main", commandId: send.commandId, effect }]
			: [];
	});
	const tasks = taskView(book);
	return {
		...(run === undefined ? {} : { active: activeView(book, run) }),
		live,
		tasks,
		...taskRunsView(book),
		...unreadNotes(book),
		...(book.servers.size === 0 ? {} : { servers: new Map(book.servers) }),
		// 8.3: a non-ended Run, a send that may still act, tasks live or unknown, a wake execution, or
		// a server live (8.7).
		anythingMayAct:
			run !== undefined ||
			live.length > 0 ||
			tasks.tag !== "none" ||
			book.wakes.some((wake) => wake.ended === undefined) ||
			book.servers.size > 0,
		// 8.4: a gate shows while its tasks are live or unknown; its labels are the current one.
		...(book.confirm === undefined || tasks.tag === "none"
			? {}
			: {
					pendingConfirm: {
						step: book.confirm.step,
						labels: [currentLabel(book)].filter((label) => label !== null),
						snapshotEntry: book.snapshotEntry,
						tasks,
					},
				}),
		lostWork: lostWork(book),
		// 8.5: a projection of its send; Failed with the covering cause when covered.
		nativeCommands: book.nativeCommands.map((command): NativeCommandView => {
			const { commandId, state } = command;
			const covered = coveringCause(book, command);
			if (
				covered !== undefined &&
				state !== "Completed" &&
				state !== "Cancelled" &&
				state !== "Failed"
			)
				return { commandId, tag: "Failed", code: covered };
			switch (state) {
				case "Sent":
				case "Started":
					return command.deadline === undefined
						? { commandId, tag: "Queued" }
						: {
								commandId,
								tag: state,
								deadline: {
									owner: "NativeCommand",
									commandId,
									at: command.deadline.at,
								},
							};
				case "Failed":
					return { commandId, tag: "Failed", code: command.code ?? "failed" };
				default:
					return { commandId, tag: state };
			}
		}),
		interactions: book.interactions.flatMap((item): InteractionView[] => {
			const { delivery } = lastAnswer(book, item);
			if (item.resolved && delivery === undefined) return [];
			const refused = refusal(book, item);
			if (delivery === undefined || refused !== undefined)
				return [
					{
						tag: "Pending",
						interactionId: item.interactionId,
						kind: item.kind,
						...(refused === undefined ? {} : { lastRefusal: refused }),
					},
				];
			return [
				{
					tag: "Answered",
					interactionId: item.interactionId,
					kind: item.kind,
					delivery:
						item.resolved || delivery.consumption.tag === "Accepted"
							? "settled"
							: delivery.transport.tag === "Sent"
								? "sent"
								: delivery.transport.tag === "Unknown"
									? "unknown"
									: "queued",
				},
			];
		}),
	};
}

/** 3.10 (AMENDMENT-2026-12-18-PERMISSION-TIMEOUT): the commandId of a permission's timeout answer. */
export const permissionTimeoutCommandId = (interactionId: string) =>
	`permission-timeout:${interactionId}`;

/** 3.10 (AMENDMENT-2026-12-18-PERMISSION-TIMEOUT): the permissions this ledger answered at their timeout. */
export const timedOutPermissionIds = (state: SessionLedgerState) => {
	const book = bookOf(state);
	return new Set(
		book.interactions.flatMap((item) =>
			item.deliveries.some(
				(index) =>
					book.sends[index]?.commandId ===
					permissionTimeoutCommandId(item.interactionId),
			)
				? [item.interactionId]
				: [],
		),
	);
};

/** 8.3 (hyx7k.17): an off-list alarm would fire here, so a daemon start is recorded first. */
export const hasOffListAlarm = (state: SessionLedgerState) =>
	offListAlarms(bookOf(state)).length > 0;

/**
 * 3.10: the interactions this ledger holds resolved by a commit, session end or the host. Those of a
 * retired runner are left out: main expires them when answered or when a replacement starts.
 */
export const resolvedInteractionIds = (state: SessionLedgerState) => {
	const book = bookOf(state);
	return new Set(
		book.interactions.flatMap((item) =>
			item.resolved &&
			book.runners.get(splitLabel(item.label).runnerId)?.retired !== true
				? [item.interactionId]
				: [],
		),
	);
};

/** 3.5 `fenceHolds`, read by `markRunning` before a start's claim `claim` (2.1 row 202). */
export const fenceHolds = (state: SessionLedgerState, claim?: string) =>
	labelWorkOutstanding(bookOf(state), claim);

/**
 * One input as main's units read it (2.1 rows 206, 207, 210-212): its Run's delivery sends (D53),
 * every execution's, so a relaunch keeps its tries (4.8); undefined for an input never admitted.
 */
export function inputPlacement(
	state: SessionLedgerState,
	inputId: string,
	claim?: string,
): InputPlacement | undefined {
	const book = bookOf(state);
	const input = book.inputs.get(inputId);
	if (input === undefined) return undefined;
	const run = findRun(book, input.runId);
	const sends = book.sends.filter(
		(send): send is Send<StartEffect | SteerEffect> =>
			delivers(send) &&
			send.runId === input.runId &&
			send.effect.inputId === inputId,
	);
	return {
		// AMENDMENT-2026-11-16 J1: a pending steer heads its own Run but is sent as a steer.
		start: !(
			input.delivery === "steer" &&
			run !== undefined &&
			(run.inputs[0] !== inputId ||
				sends.some((send) => send.effect.kind === "steer"))
		),
		steer: input.delivery === "steer",
		runOpen: run !== undefined && run.phase !== "Ended",
		place:
			input.failed !== undefined
				? "failed"
				: sends.some((send) => send.txs.some(handedOver))
					? "sent"
					: "unplaced",
		transmissions: sends
			.flatMap((send) => send.txs)
			.filter((tx) => !tx.notSent && !claimOf(tx, claim)).length,
		...noteWith(book, run, inputId),
	};
}

/**
 * 8.4 (hyx7k.9): the runs of the Restart Note that the next Run of a user's message takes, each with
 * the runner that ran it. None while a Run is active: the ledger takes no request then.
 */
export function pendingNote(
	state: SessionLedgerState,
): readonly (LedgerTaskRun & Pick<TaskRun, "runnerId">)[] {
	const book = bookOf(state);
	if (activeInputRun(book) !== undefined) return [];
	return pendingRuns(book).map((run) => ({
		...taskRunView(book, run),
		runnerId: run.runnerId,
	}));
}

/** An ended Run: its id, which names the end, and how it ended. */
type EndedRun = Pick<RunEnded, "outcome" | "reason"> & {
	readonly runId: string;
};

const endOf = (run: Run): EndedRun | undefined =>
	run.ended && { runId: run.runId, ...run.ended };

/**
 * An admitted input's Run as a wait reads it: "unrun" before it has one, "open" until that Run
 * ends, then its end; undefined for an input never admitted.
 */
export function inputRunEnd(
	state: SessionLedgerState,
	inputId: string,
): "unrun" | "open" | EndedRun | undefined {
	const book = bookOf(state);
	const input = book.inputs.get(inputId);
	if (input === undefined) return undefined;
	const run = findRun(book, input.runId);
	return run === undefined ? "unrun" : (endOf(run) ?? "open");
}

/** The latest Run's end; undefined before any Run and while the latest is open. */
export const lastRunEnd = (state: SessionLedgerState) => {
	const run = bookOf(state).runs.at(-1);
	return run && endOf(run);
};
