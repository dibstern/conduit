/**
 * The only Task Run logic a browser runs (hyx7k.5): how a root message replaces what is held, and
 * which of a root's runs a session or one of its turns shows. The Run Ledger owns every run's state;
 * what is held here is a keyed copy of what it said.
 */
import type {
	RootMessage,
	RootSessionStatus,
	RootTaskRun,
} from "./contracts/root-tasks.js";

export interface HeldRoot {
	readonly rootId: string;
	readonly version: number;
	readonly runs: ReadonlyMap<string, RootTaskRun>;
	readonly statuses: Readonly<Record<string, RootSessionStatus>>;
}

export const runKey = ({ taskId, runId }: RootTaskRun["key"]): string =>
	JSON.stringify([taskId, runId]);

const keyed = (runs: readonly RootTaskRun[]) =>
	runs.map((run) => [runKey(run.key), run] as const);

/**
 * Statuses and open runs are replaced in whole, so an open run the message lacks is dropped; ended
 * runs are replaced by key. A message older than the one held changes only its ended runs. A
 * message for another root starts afresh.
 */
export function applyRootMessage(
	current: HeldRoot | undefined,
	message: RootMessage,
): HeldRoot {
	const held = current?.rootId === message.rootId ? current : undefined;
	const { rootId, version, statuses } = message;
	const known = [...(held?.runs ?? [])];
	const ended = keyed(message.ended);
	if (held && version < held.version)
		return { ...held, runs: new Map([...known, ...ended]) };
	return {
		rootId,
		version,
		statuses,
		runs: new Map([
			...known.filter(([, run]) => run.state === "ended"),
			...keyed(message.open),
			...ended,
		]),
	};
}

type Nested = Pick<RootTaskRun, "key" | "parent" | "openedAt">;

/** Run ids sort in the order Claude's runs opened, which settles two opened in one millisecond. */
const byOpening = (a: Nested, b: Nested) =>
	a.openedAt - b.openedAt ||
	((a.key.runId ?? "") < (b.key.runId ?? "") ? -1 : 1);

/** The run a nested one names as its parent; one named by task alone is that task's latest by then. */
const parentOf = <Run extends Nested>(runs: readonly Run[], run: Run) => {
	const { parent } = run;
	if (parent === undefined) return undefined;
	return runs
		.filter(
			(other) =>
				other.key.taskId === parent.taskId &&
				(parent.runId === undefined
					? byOpening(other, run) < 0
					: other.key.runId === parent.runId),
		)
		.at(-1);
};

/** Of `runs`: every one nested beneath `tops`, at any depth, without them and parents first. */
export function runsUnder<Run extends Nested>(
	runs: readonly Run[],
	tops: readonly Run[],
): Run[] {
	const parents = new Map(runs.map((run) => [run, parentOf(runs, run)]));
	const within = new Set(tops);
	for (let size = 0; size !== within.size; ) {
		size = within.size;
		for (const [run, parent] of parents)
			if (parent && within.has(parent)) within.add(run);
	}
	return [...within].slice(tops.length);
}

/** One turn: the tool calls it made, and when it ran, for the runs no tool call launched. */
export interface TurnSpan {
	readonly calls: ReadonlySet<string>;
	readonly from: number;
	readonly until: number;
}

/**
 * The runs to show for a session, in the order they opened: a root's are all of its runs, a child
 * session's are those nested under the Task Runs it is.
 */
export function runsOf(
	held: HeldRoot | undefined,
	sessionId: string,
): RootTaskRun[] {
	if (held === undefined) return [];
	const all = [...held.runs.values()].sort(byOpening);
	if (sessionId === held.rootId) return all;
	return runsUnder(
		all,
		all.filter((run) => run.childSessionId === sessionId),
	).sort(byOpening);
}

export interface TurnRow {
	readonly run: RootTaskRun;
	/** The open runs beneath this open one, at any depth. */
	readonly nested: readonly RootTaskRun[];
}

/** The runs a turn launched: by one of its calls, or by none while it was the latest turn. */
const launchedIn = (runs: readonly RootTaskRun[], turn: TurnSpan) =>
	runs.filter((run) =>
		run.toolCallId === undefined
			? run.openedAt >= turn.from &&
				run.openedAt < turn.until &&
				parentOf(runs, run) === undefined
			: turn.calls.has(run.toolCallId),
	);

/**
 * A turn's rows, from its session's runs in opening order: each run its tool calls launched, so a
 * resumed task's runs each show in the call that launched them, and each run no call launched that
 * opened during it. An open run started beneath one of those is listed under it, or has a row of its
 * own once every run above it ended.
 */
export function turnRows(
	runs: readonly RootTaskRun[],
	turn: TurnSpan,
): TurnRow[] {
	const launched = launchedIn(runs, turn);
	if (launched.length === 0) return [];
	const beneath = runsUnder(runs, launched).filter(
		(run) => run.state !== "ended" && !run.ambient,
	);
	const rows = new Map<RootTaskRun, RootTaskRun[]>();
	const listed = new Set<RootTaskRun>();
	const add = (run: RootTaskRun) => {
		const nested =
			run.state === "ended"
				? []
				: runsUnder(runs, [run]).filter((other) => beneath.includes(other));
		rows.set(run, nested);
		for (const other of nested) listed.add(other);
	};
	for (const run of launched) add(run);
	for (const run of beneath) if (!listed.has(run)) add(run);
	return [...rows]
		.map(([run, nested]) => ({ run, nested }))
		.sort((a, b) => byOpening(a.run, b.run));
}

/** The runs a surface counts: open, checking included, and neither paused nor ambient. */
export const activeRuns = <
	Run extends Pick<RootTaskRun, "state" | "paused" | "ambient">,
>(
	runs: readonly Run[],
): Run[] =>
	runs.filter((run) => run.state !== "ended" && !run.paused && !run.ambient);
