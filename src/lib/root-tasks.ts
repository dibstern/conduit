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

type Nested = Pick<
	RootTaskRun,
	"key" | "parent" | "openedAt" | "childSessionId"
>;

/** Run ids sort in the order Claude's runs opened, which settles two opened in one millisecond. */
const byOpening = (a: Nested, b: Nested) =>
	a.openedAt - b.openedAt ||
	((a.key.runId ?? "") < (b.key.runId ?? "") ? -1 : 1);

const grouped = <Item>(
	items: readonly Item[],
	keyOf: (item: Item) => unknown,
): ReadonlyMap<unknown, readonly Item[]> => {
	const groups = new Map<unknown, Item[]>();
	for (const item of items) {
		const key = keyOf(item);
		const group = groups.get(key);
		if (group) group.push(item);
		else groups.set(key, [item]);
	}
	return groups;
};

/** Which run each of `runs` was started under, worked out once for every question asked of them. */
export function runTree<Run extends Nested>(runs: readonly Run[]) {
	const tasks = grouped(runs, ({ key }) => key.taskId);
	/** The run a nested one names as its parent; one named by task alone is that task's latest by then. */
	const parentOf = (run: Run): Run | undefined => {
		const { parent } = run;
		if (parent === undefined) return undefined;
		return tasks
			.get(parent.taskId)
			?.filter((other) =>
				parent.runId === undefined
					? byOpening(other, run) < 0
					: other.key.runId === parent.runId,
			)
			.at(-1);
	};
	const children = grouped(runs, parentOf);
	const sessions = grouped(runs, ({ childSessionId }) => childSessionId);
	return {
		parentOf,
		/** The Task Runs a child session is. */
		of: (childSessionId: string): readonly Run[] =>
			sessions.get(childSessionId) ?? [],
		/** Every run nested beneath `tops`, at any depth, without them, in the order they opened. */
		under(tops: readonly Run[]): Run[] {
			const within = new Set(tops);
			for (const run of within)
				for (const child of children.get(run) ?? []) within.add(child);
			return [...within].slice(tops.length).sort(byOpening);
		},
	};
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
	const tree = runTree(all);
	return tree.under(tree.of(sessionId));
}

export interface TurnRow {
	readonly run: RootTaskRun;
	/** The open runs beneath this open one, at any depth. */
	readonly nested: readonly RootTaskRun[];
}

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
	const tree = runTree(runs);
	// By one of its calls, or by none while it was the latest turn.
	const launched = runs.filter((run) =>
		run.toolCallId === undefined
			? run.openedAt >= turn.from &&
				run.openedAt < turn.until &&
				tree.parentOf(run) === undefined
			: turn.calls.has(run.toolCallId),
	);
	const beneath = (tops: readonly RootTaskRun[]) =>
		tree.under(tops).filter((run) => run.state !== "ended" && !run.ambient);
	const rows = new Map<RootTaskRun, RootTaskRun[]>();
	const listed = new Set<RootTaskRun>();
	const add = (run: RootTaskRun) => {
		const nested = run.state === "ended" ? [] : beneath([run]);
		rows.set(run, nested);
		for (const other of nested) listed.add(other);
	};
	for (const run of launched) add(run);
	for (const run of beneath(launched)) if (!listed.has(run)) add(run);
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
