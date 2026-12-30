/**
 * Session Activity (hyx7k.1): the one module that derives what a session row shows. CONTRACT.md 8.1
 * (2734): a read-only view over the Run Ledger and the goal tracker. It reads the ledger's Task Run
 * view with the session's servers, its active Run and its open prompts, and answers the row's
 * status, attention, why-busy reasons and header count. Foreground and background stay separate
 * facts; the label is derived from them.
 */
import { Equal } from "effect";
import type {
	RootMessage,
	RootSessionStatus,
	RootTaskRun,
} from "../contracts/root-tasks.js";
import type {
	LedgerView,
	TaskKey,
} from "../provider/run-ledger/run-ledger-model.js";
import { activeRuns, runKey, runTree } from "../root-tasks.js";
import {
	type BackgroundTask,
	type BackgroundWork,
	backgroundTaskText,
	type SessionActivityLabel,
	type SessionActivityView,
	type SessionAttention,
	type SessionBackgroundActivity,
	type SessionInfo,
} from "../shared-types.js";

/** One Task Run, all Session Activity reads of a task: the ledger's state and its owners' links. */
export type TaskRunView = Omit<RootTaskRun, "class">;

export interface SessionActivityFacts {
	/** The ledger's active Run, any phase from Queued to Settling; a wake names its waking task. */
	readonly run?: {
		readonly origin: "input" | "wake";
		readonly wakeTask?: TaskKey | undefined;
	};
	/** The session's Task Runs, in every state. */
	readonly runs: readonly TaskRunView[];
	/** 8.3: its runner's list is Unknown until it lists or confirms, with or without runs. */
	readonly listUnknown?: true;
	/** 8.7: the session's servers, each linked to the run that serves it when known. */
	readonly servers: readonly {
		readonly role: "serving" | "awaited";
		readonly taskKey?: TaskKey | undefined;
	}[];
	readonly prompts: { readonly approvals: number; readonly questions: number };
	/** Carried for the goal view; CONTRACT.md 8.1 (2734) and 8.3 (2849) give a goal no activity term. */
	readonly goal?: SessionActivityView["goal"];
}

/** What a run's row shows from the run's own owners, by `runKey` (hyx7k.5). */
export type RunLinks = ReadonlyMap<
	string,
	Pick<TaskRunView, "detail" | "childSessionId" | "parent">
>;

/** Session Activity's input from the Run Ledger: a session's runs, servers and active Run. */
export const ledgerFacts = (
	ledger: Pick<LedgerView, "active" | "tasks" | "servers" | "taskRuns">,
	links: RunLinks,
): Omit<SessionActivityFacts, "prompts" | "goal"> => ({
	...(ledger.active ? { run: ledger.active } : {}),
	runs: (ledger.taskRuns ?? []).map(({ cwd: _, ...run }) => ({
		...links.get(runKey(run.key)),
		...run,
	})),
	...(ledger.tasks.tag === "unknown" ? { listUnknown: true as const } : {}),
	servers: [...(ledger.servers?.values() ?? [])],
});

/** The servers linked to any of `runs` (8.7). */
const serversOf = (
	runs: readonly TaskRunView[],
	servers: SessionActivityFacts["servers"],
) => {
	const keys = new Set(runs.map(({ key }) => runKey(key)));
	return servers.filter(
		({ taskKey }) => taskKey !== undefined && keys.has(runKey(taskKey)),
	);
};

/**
 * 8.2 (CONTRACT.md 2778-2782): a run's class, derived and never stored. A work run whose linked
 * servers are all serving reads serving, so it falls back the moment its server goes.
 */
const classOf = (
	run: TaskRunView,
	servers: SessionActivityFacts["servers"],
): "work" | "monitoring" | "serving" => {
	if (run.kind === "monitor") return "monitoring";
	const own = serversOf([run], servers);
	return own.length > 0 && own.every((server) => server.role !== "awaited")
		? "serving"
		: "work";
};

/** The active background runs a row lists, and those it shows greyed while checking (8.3). */
const openRuns = (facts: SessionActivityFacts) => {
	const open = activeRuns(facts.runs).filter((run) => run.backgrounded);
	const stale = open.filter((run) => run.checking);
	return {
		live: open.filter((run) => !run.checking),
		stale,
		unknown: facts.listUnknown === true || stale.length > 0,
	};
};

const awaitsServer = ({ servers }: Pick<SessionActivityFacts, "servers">) =>
	servers.some((server) => server.role === "awaited");

/**
 * F11: the runs the status reads: every open one, checking and stopping included, not the rows
 * drawn as live. Paused and ambient runs never count, and a foreground run counts only as work.
 */
const countedRuns = ({
	runs,
	servers,
}: Pick<SessionActivityFacts, "runs" | "servers">) =>
	activeRuns(runs).filter(
		(run) => run.backgrounded || classOf(run, servers) === "work",
	);

const backgroundOf = (
	facts: Omit<SessionActivityFacts, "prompts" | "goal">,
): SessionBackgroundActivity => {
	const counted = countedRuns(facts);
	const classes = new Set(counted.map((run) => classOf(run, facts.servers)));
	// 8.7 (2996): an awaited server reads as working, a serving one as calm.
	if (classes.has("work") || awaitsServer(facts)) return "work";
	if (facts.listUnknown || counted.some((run) => run.checking))
		return "unknown";
	if (classes.has("serving") || facts.servers.length > 0) return "serving";
	if (classes.has("monitoring")) return "monitoring";
	return "none";
};

export type Running = Exclude<SessionActivityLabel, "needs-you">;

/** What runs, without the prompts. */
export const runningOf = (
	view: Pick<SessionActivityView, "foreground" | "background">,
): Running =>
	view.foreground === "working" || view.background === "work"
		? "working"
		: view.background === "none"
			? "idle"
			: "background";

export const deriveSessionActivity = (
	facts: SessionActivityFacts,
): SessionActivityView => {
	const needsYou: SessionActivityView["needsYou"] =
		facts.prompts.approvals > 0
			? "approval"
			: facts.prompts.questions > 0
				? "reply"
				: undefined;
	const parts: Omit<SessionActivityView, "label" | "goal"> = {
		foreground: facts.run ? "working" : "idle",
		background: backgroundOf(facts),
		...(needsYou ? { needsYou } : {}),
	};
	return {
		...parts,
		label: parts.needsYou ? "needs-you" : runningOf(parts),
		...(facts.goal ? { goal: facts.goal } : {}),
	};
};

/** The runs a row lists, the greyed ones while checking, and what woke a wake Run. */
export interface SessionTasks {
	/** Absent while checking: unknown runs are neither work nor monitoring. */
	readonly work?: BackgroundWork;
	/** The open runs, in the order they opened: the header counts these. */
	readonly tasks: readonly BackgroundTask[];
	/** 8.3: a reattached runner's runs, unknown until it lists or confirms. */
	readonly checking?: true;
	/** While checking, the last known runs, shown greyed: never live, never in the header's count. */
	readonly stale?: readonly BackgroundTask[];
	/** 8.3: the active Run is a wake, named by its waking run's description when known. */
	readonly wakeRun?: { readonly task?: string };
}

type RunTree = ReturnType<typeof runTree<TaskRunView>>;

/** The tasks a run was started under, nearest first; a loop ends. */
const ancestorsOf = (tree: RunTree, run: TaskRunView): string[] => {
	const chain: string[] = [];
	let at: TaskRunView | undefined = run;
	while (at?.parent && !chain.includes(at.parent.taskId)) {
		chain.push(at.parent.taskId);
		at = tree.parentOf(at);
	}
	return chain;
};

const rowTask = (
	run: TaskRunView,
	ancestorTaskIds: readonly string[],
): BackgroundTask => ({
	id: run.key.taskId,
	type: run.taskType,
	kind: run.kind,
	description: run.description,
	firstSeenAt: run.openedAt,
	...(run.detail === undefined ? {} : { detail: run.detail }),
	...(run.childSessionId === undefined
		? {}
		: { childSessionId: run.childSessionId }),
	...(run.parent === undefined ? {} : { parentTaskId: run.parent.taskId }),
	...(ancestorTaskIds.length > 1 ? { ancestorTaskIds } : {}),
});

const listed = (runs: readonly TaskRunView[], tree: RunTree) =>
	runs
		.map((run) => rowTask(run, ancestorsOf(tree, run)))
		.sort((a, b) => a.firstSeenAt - b.firstSeenAt);

/** A serving server alone is no task; its calm shows through the activity view. */
const workOf = (
	facts: SessionActivityFacts,
	{ live, unknown }: ReturnType<typeof openRuns>,
): BackgroundWork | undefined => {
	if (unknown) return undefined;
	if (
		awaitsServer(facts) ||
		live.some((run) => classOf(run, facts.servers) === "work")
	)
		return "working";
	return live.length > 0 ? "monitoring" : undefined;
};

/** A wake naming a run is that run's; one naming only a task is any described run's of it. */
const wokenBy =
	(woke: TaskKey | undefined) =>
	({ key, description }: TaskRunView) =>
		description !== "" &&
		key.taskId === woke?.taskId &&
		(woke.runId === undefined || key.runId === woke.runId);
const wakeRunOf = (facts: SessionActivityFacts): SessionTasks["wakeRun"] => {
	if (facts.run?.origin !== "wake") return undefined;
	// The latest: run ids sort in the order runs opened.
	const task = facts.runs
		.filter(wokenBy(facts.run.wakeTask))
		.reduce<TaskRunView | undefined>(
			(latest, run) =>
				(run.key.runId ?? "") >= (latest?.key.runId ?? "") ? run : latest,
			undefined,
		)?.description;
	return task ? { task } : {};
};

/** Undefined when the row shows no tasks, no background work and no wake. */
export const deriveSessionTasks = (
	facts: SessionActivityFacts,
): SessionTasks | undefined => {
	const open = openRuns(facts);
	const work = workOf(facts, open);
	const wakeRun = wakeRunOf(facts);
	// Live runs always carry work, so no work and no checking means none are listed.
	if (!work && !open.unknown && !wakeRun) return undefined;
	const tree = runTree(facts.runs);
	return {
		...(work ? { work } : {}),
		tasks: listed(open.live, tree),
		...(open.unknown ? { checking: true as const } : {}),
		...(open.stale.length > 0 ? { stale: listed(open.stale, tree) } : {}),
		...(wakeRun ? { wakeRun } : {}),
	};
};

/** One runtime root as the store holds it. */
export interface RootFacts
	extends Omit<SessionActivityFacts, "prompts" | "goal"> {
	readonly rootId: string;
	/** The root's child sessions; `running`: its own Run is open. */
	readonly children: readonly {
		readonly id: string;
		readonly running: boolean;
	}[];
}

/** A row's status: the first that holds, in `RootSessionStatusSchema`'s order. */
const statusOf = (
	facts: Omit<SessionActivityFacts, "prompts" | "goal">,
): RootSessionStatus => {
	const background = backgroundOf(facts);
	if (facts.run || background === "work") return "working";
	if (background !== "none") return background;
	return facts.runs.some(
		(run) => run.state !== "ended" && run.paused && !run.ambient,
	)
		? "paused"
		: "idle";
};

/**
 * A child session's facts: the Task Run it is stands for its own Run, so a paused one pauses it
 * whatever its turn says, and the runs nested under it are its background.
 */
const childFacts = (
	{ servers }: RootFacts,
	tree: RunTree,
	{ id, running }: RootFacts["children"][number],
) => {
	const agent = tree.of(id);
	// Ambient keeps a run out of its root's count, not out of the session it is.
	const paused = agent
		.filter((run) => run.state !== "ended" && run.paused)
		.map((run) => ({ ...run, ambient: false }));
	const nested = tree.under(agent);
	return {
		...(paused.length === 0 && (running || activeRuns(agent).length > 0)
			? { run: { origin: "input" as const } }
			: {}),
		runs: [...paused, ...nested],
		servers: serversOf([...agent, ...nested], servers),
	};
};

/** hyx7k.5: everything a root shows: its runs and every session row's status. */
export const deriveRootMessage = (root: RootFacts): RootMessage => {
	const tree = runTree<TaskRunView>(root.runs);
	const runs = root.runs.map((run) => ({
		...run,
		class: classOf(run, root.servers),
	}));
	return {
		rootId: root.rootId,
		open: runs.filter((run) => run.state !== "ended"),
		ended: runs.filter((run) => run.state === "ended"),
		statuses: Object.fromEntries([
			[root.rootId, statusOf(root)],
			...root.children.map(
				(child) => [child.id, statusOf(childFacts(root, tree, child))] as const,
			),
		]),
	};
};

/**
 * What a stream that last sent `sent` sends of `now`: the open runs and statuses whole, with the
 * ended runs it has not sent as they are now. Nothing when `now` shows nothing new.
 */
export const changedSince = (
	sent: RootMessage | undefined,
	now: RootMessage,
): RootMessage | undefined => {
	if (sent === undefined) return now;
	const before = new Map(
		[...sent.open, ...sent.ended].map((run) => [runKey(run.key), run]),
	);
	const ended = now.ended.filter(
		(run) => !Equal.equals(run, before.get(runKey(run.key))),
	);
	return ended.length === 0 &&
		Equal.equals(sent.open, now.open) &&
		Equal.equals(sent.statuses, now.statuses)
		? undefined
		: { ...now, ended };
};

const rank: Record<SessionActivityLabel, number> = {
	idle: 0,
	background: 1,
	working: 2,
	"needs-you": 3,
};

/** A session's activity as the sessions feed reads it, for the prompts its row shows. */
export type ActivityOf = (
	sessionId: string,
	prompts: SessionActivityFacts["prompts"],
) => SessionActivityView;

/**
 * One roll-up for a root and its members (children and side threads). Prompts roll up as counts,
 * so needs-you never hides what runs. A live background agent is a task of its root, so its own
 * turn reads as the root's background, never its foreground.
 */
export const rollUpActivity = (
	own: SessionActivityView,
	members: readonly {
		readonly activity: SessionActivityView;
		readonly backgroundChild?: boolean;
	}[],
): Running =>
	[{ activity: own }, ...members]
		.map(({ activity, backgroundChild }: (typeof members)[number]) => {
			const label = runningOf(activity);
			return backgroundChild && label === "working" ? "background" : label;
		})
		.reduce((top, label) => (rank[label] > rank[top] ? label : top), "idle");

/** 8.1 (2734), 5dwwx.35: busy while the session's own Run is active, retry while it is retried. */
export const rowStatus = (
	activity: SessionActivityView | undefined,
	retrying = false,
): SessionInfo["status"] =>
	activity?.foreground !== "working" ? "idle" : retrying ? "retry" : "busy";

/** The indicator's running tiers: what the family runs, else whether its last turn is unread. */
export const runningAttention = (
	running: Running,
	unread: boolean,
): SessionAttention =>
	running === "working"
		? "working"
		: running === "background"
			? "monitoring"
			: unread
				? "done-unread"
				: "idle";

/** What needs the user shows first, then the last turn's error, then what runs. */
export const rowAttention = (
	row: {
		readonly approvals: number;
		readonly questions: number;
		readonly errored: boolean;
		readonly unread: boolean;
	},
	running: Running,
): SessionAttention => {
	if (row.approvals > 0) return "needs-approval";
	if (row.questions > 0) return "needs-reply";
	if (row.errored) return "error";
	return runningAttention(running, row.unread);
};

/** One thing the session holds open, with when it started. */
export interface WhyBusyItem {
	readonly label: string;
	readonly since?: number;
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
			readonly activity: "work" | "monitoring" | "serving";
			readonly tasks: readonly WhyBusyItem[];
			readonly servers: readonly WhyBusyItem[];
	  }
	| { readonly kind: "checking"; readonly stale: readonly WhyBusyItem[] }
	| { readonly kind: "members" };

export type BusyRow = Pick<
	SessionInfo,
	| "attention"
	| "processing"
	| "activity"
	| "wakeRun"
	| "pendingPermissionCount"
	| "pendingQuestionCount"
	| "backgroundTasks"
	| "servers"
	| "staleTasks"
>;

/** The indicator's tiers that read busy: what runs, and what waits on the user. */
const BUSY: ReadonlySet<SessionAttention> = new Set([
	"needs-approval",
	"needs-reply",
	"working",
	"monitoring",
]);

const itemsOf = (tasks: readonly BackgroundTask[] = []): WhyBusyItem[] =>
	tasks.map((task) => ({
		label: backgroundTaskText(task),
		since: task.firstSeenAt,
	}));

const needsYouReason = (row: BusyRow): WhyBusyReason => ({
	kind: "needs-you",
	approvals: row.pendingPermissionCount ?? 0,
	questions: row.pendingQuestionCount ?? 0,
});

// CONTRACT.md 147 gives queued inputs to the inbox, not to SessionActivity (2734): they show only
// under the active Run, which counts from Queued, never as a busy reason of their own.
const runReason = (row: BusyRow, queued: number): WhyBusyReason => ({
	kind: "run",
	origin: row.wakeRun ? "wake" : "input",
	...(row.wakeRun?.task === undefined ? {} : { task: row.wakeRun.task }),
	queued,
});

/**
 * What runs in the background, then the runs being checked, greyed. A checking work run reads
 * working (F11), and its greyed row is the reason.
 */
const backgroundReasons = (
	row: BusyRow,
	background: SessionBackgroundActivity,
): readonly WhyBusyReason[] => {
	if (background === "none") return [];
	const stale = itemsOf(row.staleTasks);
	const checking: WhyBusyReason = { kind: "checking", stale };
	if (background === "unknown") return [checking];
	const tasks = itemsOf(row.backgroundTasks);
	const servers = (row.servers ?? []).map((server) => ({
		label: `${server.command} :${server.port}`,
		since: server.startedAt,
	}));
	return [
		...(stale.length > 0 && tasks.length === 0 && servers.length === 0
			? []
			: [
					{
						kind: "background",
						activity: background,
						tasks,
						servers,
					} as const,
				]),
		...(stale.length > 0 ? [checking] : []),
	];
};

/** The indicator rolls up side threads and subagents (rollUpActivity); the row's own view does not. */
const rolledOf = (row: BusyRow): Running =>
	row.processing
		? "working"
		: row.attention === "monitoring"
			? "background"
			: "idle";

/**
 * Why a row reads busy (82tn.56), every reason from its Session Activity view; undefined while the
 * indicator reads calm. `queued`: the inputs waiting behind the Run.
 */
export const busyReasons = (
	row: BusyRow,
	queued: number,
): readonly WhyBusyReason[] | undefined => {
	const activity = row.activity;
	if (!activity || !BUSY.has(row.attention ?? "idle")) return undefined;
	return [
		...(activity.needsYou ? [needsYouReason(row)] : []),
		...(activity.foreground === "working" ? [runReason(row, queued)] : []),
		...backgroundReasons(row, activity.background),
		...(rank[rolledOf(row)] > rank[runningOf(activity)]
			? [{ kind: "members" } as const]
			: []),
	];
};
