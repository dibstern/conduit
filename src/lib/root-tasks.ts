/**
 * The only Task Run logic a browser runs (hyx7k.5): how a root message replaces what is held, which
 * of a root's runs a session or one of its turns shows, what state each shows, how many count, and
 * what a session row reads beside them. The Run Ledger owns every run's state; what is held here is
 * a keyed copy of what it said.
 */
import type {
	RootMessage,
	RootSessionStatus,
	RootTaskRun,
} from "./contracts/root-tasks.js";
import type {
	ListedRootsFrame,
	RootTasksEnvelope,
} from "./contracts/ws-rpc.js";
import {
	backgroundTaskText,
	type SessionAttention,
	type SessionInfo,
} from "./shared-types.js";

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

/** The session list's roots, by id. It sends a root's open runs whole and never an ended one. */
export type ListedRoots = ReadonlyMap<string, HeldRoot>;

/** A whole frame replaces what is held; a message that names no session lets go of its root. */
export function applyListedRoots(
	held: ListedRoots,
	{ whole, roots }: Pick<ListedRootsFrame, "whole" | "roots">,
): ListedRoots {
	const next = new Map(whole ? [] : held);
	for (const message of roots)
		if (Object.keys(message.statuses).length === 0) next.delete(message.rootId);
		else next.set(message.rootId, applyRootMessage(undefined, message));
	return next;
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

/** A stopped run and a lost one were both cut short; one the ledger ended says why. */
export type LaunchOutcome = "completed" | "failed" | "interrupted";

export type LaunchState =
	/** One a Stop was asked for runs, or waits paused, until it ends. */
	| { readonly kind: "running" | "paused"; readonly stopping?: true }
	| {
			readonly kind: "finished";
			readonly outcome: LaunchOutcome;
			readonly reason?: string;
	  };

function launchState(run: RootTaskRun): LaunchState {
	if (run.state !== "ended")
		return {
			kind: run.paused ? "paused" : "running",
			...(run.state === "stopping" ? { stopping: true } : {}),
		};
	const kind = "finished";
	switch (run.outcome) {
		case "failed":
			return { kind, outcome: "failed" };
		case "stopped":
			return {
				kind,
				outcome: "interrupted",
				...(run.reason === undefined ? {} : { reason: run.reason }),
			};
		case "lost":
			return { kind, outcome: "interrupted", reason: run.reason ?? "lost" };
		default:
			return { kind, outcome: "completed" };
	}
}

/** A shell its agent waits on is an ordinary step; an agent is a task either way. */
const isTask = (run: Pick<RootTaskRun, "backgrounded" | "taskType">): boolean =>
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
	/** The turn's part of the count: its open rows' tasks and those beneath them. */
	readonly running: readonly RootTaskRun[];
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
	const open = listed.filter(({ run }) => run.state !== "ended");
	return {
		open,
		finished: listed.filter(({ run }) => run.state === "ended"),
		launches,
		uncalled: listed.filter(
			({ run }) => run.backgrounded && run.toolCallId === undefined,
		),
		// A task called by the turn can also be beneath another it called.
		running: activeTasks([
			...new Set(open.flatMap(({ run, nested }) => [run, ...nested])),
		]),
	};
}

/** Open runs, checking included, that are neither paused nor ambient. */
export const activeRuns = <
	Run extends Pick<RootTaskRun, "state" | "paused" | "ambient">,
>(
	runs: readonly Run[],
): Run[] =>
	runs.filter((run) => run.state !== "ended" && !run.paused && !run.ambient);

/** The tasks every surface counts (F14), of a session's runs or of a turn's rows and those beneath. */
export const activeTasks = (runs: readonly RootTaskRun[]): RootTaskRun[] =>
	activeRuns(runs).filter(isTask);

type Task = Pick<RootTaskRun, "state" | "backgrounded" | "taskType">;

/** What stopping every task stops: a paused or ambient one ends with its session's process too. */
export const openTasks = <Run extends Task>(runs: readonly Run[]): Run[] =>
	runs.filter((run) => run.state !== "ended" && isTask(run));

/**
 * The task ids stopping `named` stops, from every run of their root, the ended ones that others were
 * started under included: the open tasks beneath each, the latest first, then itself.
 */
export function stopTaskIds<Run extends Nested & Task>(
	runs: readonly Run[],
	named: readonly string[],
): string[] {
	const tree = runTree(runs);
	const withBeneath = named.flatMap((taskId) => [
		...openTasks(tree.under(runs.filter((run) => run.key.taskId === taskId)))
			.reverse()
			.map(({ key }) => key.taskId),
		taskId,
	]);
	return [...new Set(withBeneath)];
}

/** The tasks closing a session ends; undefined while the server cannot say. */
export function tasksClosingEnds(
	held: HeldRoot | undefined,
	sessionId: string,
): RootTaskRun[] | undefined {
	const tasks = openTasks(runsOf(held, sessionId));
	const known =
		held?.statuses[sessionId] !== "unknown" &&
		tasks.length > 0 &&
		tasks.every(({ checking }) => !checking);
	return known ? tasks : undefined;
}

/** A session row's own facts: none is of a Task Run. */
export type BusyRow = Pick<
	SessionInfo,
	| "id"
	| "status"
	| "attention"
	| "wakeRun"
	| "servers"
	| "pendingPermissionCount"
	| "pendingQuestionCount"
>;

/** The status word: a session's own Run joined with its tasks. A paused agent's open turn is paused. */
const statusOf = (
	row: Pick<BusyRow, "id" | "status">,
	held: HeldRoot | undefined,
): RootSessionStatus => {
	const tasks = held?.statuses[row.id] ?? "idle";
	const running = row.status !== undefined && row.status !== "idle";
	return running && (tasks !== "paused" || row.id === held?.rootId)
		? "working"
		: tasks;
};

/** What a row's indicator shows: what needs the user, the last turn's error, what runs, an unread end. */
export const sessionIndicator = (
	row: Pick<BusyRow, "id" | "status" | "attention">,
	held: HeldRoot | undefined,
): SessionAttention => {
	const own = row.attention ?? "idle";
	if (own !== "idle" && own !== "done-unread") return own;
	switch (statusOf(row, held)) {
		case "working":
			return "working";
		case "unknown":
		case "serving":
		case "monitoring":
			return "monitoring";
		default:
			return own;
	}
};

/** One thing the session holds open, with when it started. */
export interface WhyBusyItem {
	readonly label: string;
	readonly since: number;
}

export type WhyBusyReason =
	| {
			readonly kind: "needs-you";
			readonly approvals: number;
			readonly questions: number;
	  }
	| {
			readonly kind: "run";
			readonly origin: "input" | "wake";
			/** The task that woke a wake Run, when known. */
			readonly task?: string;
			/** Inputs waiting behind the Run (the pending tray). */
			readonly queued: number;
	  }
	| {
			readonly kind: "background";
			readonly activity: RootTaskRun["class"];
			readonly tasks: readonly WhyBusyItem[];
			readonly servers: readonly WhyBusyItem[];
	  }
	| { readonly kind: "checking"; readonly stale: readonly WhyBusyItem[] }
	| { readonly kind: "members" };

const itemsOf = (runs: readonly RootTaskRun[]): WhyBusyItem[] =>
	runs.map((run) => ({ label: backgroundTaskText(run), since: run.openedAt }));

/** What waits on the user, then the row's own Run with the `queued` inputs behind it. */
const rowReasons = (row: BusyRow, queued: number): WhyBusyReason[] => {
	const approvals = row.pendingPermissionCount ?? 0;
	const questions = row.pendingQuestionCount ?? 0;
	const { wakeRun, status = "idle" } = row;
	return [
		...(approvals + questions > 0
			? [{ kind: "needs-you", approvals, questions } as const]
			: []),
		...(status === "idle"
			? []
			: [
					{
						kind: "run",
						origin: wakeRun ? "wake" : "input",
						...(wakeRun?.task === undefined ? {} : { task: wakeRun.task }),
						queued,
					} as const,
				]),
	];
};

/** An awaited server is work and a serving one calm (8.7), as in the server's own status. */
const activityOf = (
	tasks: readonly RootTaskRun[],
	servers: NonNullable<BusyRow["servers"]>,
): RootTaskRun["class"] => {
	const has = (wanted: RootTaskRun["class"]) =>
		tasks.some((task) => task.class === wanted);
	if (has("work") || servers.some(({ role }) => role === "awaited"))
		return "work";
	return has("serving") || servers.length > 0 ? "serving" : "monitoring";
};

/** The tasks and servers running in the background, then the tasks being checked (8.3), greyed. */
const taskReasons = (
	{ servers = [] }: BusyRow,
	counted: readonly RootTaskRun[],
	checking: boolean,
): WhyBusyReason[] => {
	const live = counted.filter((task) => !task.checking);
	const stale = counted.filter((task) => task.checking);
	return [
		...(live.length + servers.length > 0
			? [
					{
						kind: "background",
						activity: activityOf(live, servers),
						tasks: itemsOf(live),
						servers: servers.map(({ command, port, startedAt }) => ({
							label: `${command} :${port}`,
							since: startedAt,
						})),
					} as const,
				]
			: []),
		...(checking || stale.length > 0
			? [{ kind: "checking", stale: itemsOf(stale) } as const]
			: []),
	];
};

const CALM: ReadonlySet<SessionAttention> = new Set([
	"error",
	"done-unread",
	"idle",
]);

/** Why a row reads busy (82tn.56); undefined while its indicator is calm. */
export const busyReasons = (
	row: BusyRow,
	held: HeldRoot | undefined,
	queued: number,
): readonly WhyBusyReason[] | undefined => {
	if (CALM.has(sessionIndicator(row, held))) return undefined;
	const runs = activeRuns(runsOf(held, row.id));
	const checking = held?.statuses[row.id] === "unknown";
	const reasons = [
		...rowReasons(row, queued),
		...taskReasons(row, runs.filter(isTask), checking),
	];
	if (reasons.length > 0) return reasons;
	// A step its agent waits on is no task to list; with none, a subagent's own turn is what runs.
	return runs.length > 0
		? [{ kind: "background", activity: "work", tasks: [], servers: [] }]
		: [{ kind: "members" }];
};
