/**
 * The only Task Run logic a browser runs (hyx7k.5): how a root message replaces what is held, which
 * of a root's runs a session or one of its turns shows, and what state each shows. The Run Ledger
 * owns every run's state; what is held here is a keyed copy of what it said.
 */
import type {
	RootMessage,
	RootSessionStatus,
	RootTaskRun,
} from "./contracts/root-tasks.js";
import type { RootTasksEnvelope } from "./contracts/ws-rpc.js";

export interface HeldRoot {
	readonly rootId: string;
	readonly runs: ReadonlyMap<string, RootTaskRun>;
	readonly statuses: Readonly<Record<string, RootSessionStatus>>;
}

export const runKey = ({ taskId, runId }: RootTaskRun["key"]): string =>
	JSON.stringify([taskId, runId]);

const keyed = (runs: readonly RootTaskRun[]) =>
	runs.map((run) => [runKey(run.key), run] as const);

/**
 * Statuses and open runs are replaced in whole, so an open run the message lacks is dropped; ended
 * runs are replaced by key. A message for another root starts afresh.
 */
export function applyRootMessage(
	current: HeldRoot | undefined,
	{ rootId, open, ended, statuses }: RootMessage,
): HeldRoot {
	const held = current?.rootId === rootId ? [...current.runs] : [];
	return {
		rootId,
		statuses,
		runs: new Map([
			...held.filter(([, run]) => run.state === "ended"),
			...keyed(open),
			...keyed(ended),
		]),
	};
}

/** What is held once `envelope` is read. A snapshot replaces it all; an empty one's root is gone. */
export function applyRootEnvelope(
	held: HeldRoot | undefined,
	envelope: RootTasksEnvelope,
): HeldRoot | undefined {
	switch (envelope._tag) {
		case "snapshot":
			return envelope.rows.reduce<HeldRoot | undefined>(
				applyRootMessage,
				undefined,
			);
		case "upsert":
			return applyRootMessage(held, envelope.item);
		case "remove":
			return undefined;
		default:
			return held;
	}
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

const openedIn = (turn: TurnSpan, run: RootTaskRun) =>
	run.openedAt >= turn.from && run.openedAt < turn.until;

const isOpenWork = (run: RootTaskRun) => run.state !== "ended" && !run.ambient;

/**
 * A turn's rows, from its session's runs in opening order: each run its tool calls launched, so a
 * resumed task's runs each show in the call that launched them, and each run no call launched that
 * opened during it. An open run started beneath one of those is listed under it, or has a row of its
 * own once every run above it ended or is one that `heads` says lists nothing.
 */
export function turnRows(
	runs: readonly RootTaskRun[],
	turn: TurnSpan,
	heads: (run: RootTaskRun) => boolean = () => true,
): TurnRow[] {
	const tree = runTree(runs);
	const launched = runs.filter((run) =>
		run.toolCallId === undefined
			? openedIn(turn, run) && tree.parentOf(run) === undefined
			: turn.calls.has(run.toolCallId),
	);
	const beneath = (tops: readonly RootTaskRun[]) =>
		tree.under(tops).filter(isOpenWork);
	const rows = new Map<RootTaskRun, RootTaskRun[]>();
	const listed = new Set<RootTaskRun>();
	const add = (run: RootTaskRun) => {
		const nested = run.state !== "ended" && heads(run) ? beneath([run]) : [];
		rows.set(run, nested);
		for (const other of nested) listed.add(other);
	};
	for (const run of launched) add(run);
	const called = new Set(rows.keys());
	for (const run of beneath(launched)) if (!listed.has(run)) add(run);
	return [...rows]
		.map(([run, nested]) => ({ run, nested }))
		.filter(({ run }) => called.has(run) || !listed.has(run))
		.sort((a, b) => byOpening(a.run, b.run));
}

/** The groups a turn lists its tasks under, in order. */
export const TASK_GROUPS = ["subagent", "shell", "workflow", "other"] as const;
export type TaskGroup = (typeof TASK_GROUPS)[number];

const GROUP_OF: Readonly<Record<string, TaskGroup>> = {
	local_bash: "shell",
	local_agent: "subagent",
	remote_agent: "subagent",
	in_process_teammate: "subagent",
	local_workflow: "workflow",
};

/** A task of an SDK task_type conduit does not know is Other. */
export const taskGroup = (taskType: string | undefined): TaskGroup =>
	GROUP_OF[taskType ?? ""] ?? "other";

/** A stopped run and a lost one were both cut short; a lost one says why. */
export type LaunchOutcome = "completed" | "failed" | "interrupted";

export type LaunchState =
	| { readonly kind: "running" }
	| { readonly kind: "paused" }
	| {
			readonly kind: "finished";
			readonly outcome: LaunchOutcome;
			readonly reason?: string;
	  };

function launchState(run: RootTaskRun): LaunchState {
	if (run.state !== "ended") return { kind: run.paused ? "paused" : "running" };
	const kind = "finished";
	switch (run.outcome) {
		case "failed":
			return { kind, outcome: "failed" };
		case "stopped":
			return { kind, outcome: "interrupted" };
		case "lost":
			return { kind, outcome: "interrupted", reason: run.reason ?? "lost" };
		default:
			return { kind, outcome: "completed" };
	}
}

/** A shell its agent waits on is an ordinary step; an agent is a task either way. */
const isTask = (run: RootTaskRun): boolean =>
	run.backgrounded || taskGroup(run.taskType) === "subagent";

export interface TaskRow extends TurnRow {
	readonly state: LaunchState;
}

/** A turn's tasks. The lists share their rows, so a row is one object wherever it shows. */
export interface TaskRows {
	readonly open: readonly TaskRow[];
	readonly finished: readonly TaskRow[];
	/** Every task by the call that launched it. An ambient one shows there alone. */
	readonly launches: readonly TaskRow[];
	/** Those of `open` and `finished` that need a launching row of their own: no call has one. */
	readonly uncalled: readonly TaskRow[];
}

export function turnTaskRows(
	runs: readonly RootTaskRun[],
	turn: TurnSpan,
): TaskRows {
	const isListed = (run: RootTaskRun) => isTask(run) && !run.ambient;
	const launches = turnRows(runs, turn, isListed)
		.filter(({ run }) => isTask(run))
		.map(({ run, nested }) => ({
			run,
			nested: nested.filter(isTask),
			state: launchState(run),
		}));
	const listed = launches.filter(({ run }) => isListed(run));
	return {
		open: listed.filter(({ run }) => run.state !== "ended"),
		finished: listed.filter(({ run }) => run.state === "ended"),
		launches,
		uncalled: listed.filter(
			({ run }) => run.backgrounded && run.toolCallId === undefined,
		),
	};
}

/** The runs a surface counts: open, checking included, and neither paused nor ambient. */
export const activeRuns = <
	Run extends Pick<RootTaskRun, "state" | "paused" | "ambient">,
>(
	runs: readonly Run[],
): Run[] =>
	runs.filter((run) => run.state !== "ended" && !run.paused && !run.ambient);
