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
 * runs are replaced by key. A message older than the one held changes only its ended runs.
 */
export function applyRootMessage(
	held: HeldRoot | undefined,
	message: RootMessage,
): HeldRoot {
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

/** Of `runs`, in the order they opened: every one nested beneath `tops`, at any depth, without them. */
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
	return runs.filter((run) => within.has(run) && !tops.includes(run));
}

/** One turn: the tool calls it made, and when it ran, for the runs no tool call launched. */
export interface TurnSpan {
	readonly calls: ReadonlySet<string>;
	readonly from: number;
	readonly until: number;
}

/**
 * The runs to show for a session, in the order they opened: a root's are all of its runs, a child
 * session's are those nested under the Task Runs it is. With a turn, only the runs its tool calls
 * launched and what those started. A resumed task's runs each belong to the call that launched them.
 */
export function runsOf(
	held: HeldRoot | undefined,
	sessionId: string,
	turn?: TurnSpan,
): RootTaskRun[] {
	if (held === undefined) return [];
	const all = [...held.runs.values()].sort(byOpening);
	const runs =
		sessionId === held.rootId
			? all
			: runsUnder(
					all,
					all.filter((run) => run.childSessionId === sessionId),
				);
	if (turn === undefined) return runs;
	const launched = runs.filter((run) =>
		run.toolCallId === undefined
			? run.parent === undefined &&
				run.openedAt >= turn.from &&
				run.openedAt < turn.until
			: turn.calls.has(run.toolCallId),
	);
	const nested = new Set([...launched, ...runsUnder(runs, launched)]);
	return runs.filter((run) => nested.has(run));
}

/** The runs a surface counts: open, checking included, and neither paused nor ambient. */
export const activeRuns = <
	Run extends Pick<RootTaskRun, "state" | "paused" | "ambient">,
>(
	runs: readonly Run[],
): Run[] =>
	runs.filter((run) => run.state !== "ended" && !run.paused && !run.ambient);
