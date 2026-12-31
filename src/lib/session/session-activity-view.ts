/**
 * Session Activity (hyx7k.1): the one module that derives what a session is doing. CONTRACT.md 8.1
 * (2734): a read-only view over the Run Ledger. It reads the ledger's Task Run
 * view with the session's servers, its active Run and its open prompts, and answers a root's
 * message, the server's own status questions and the attention a session row keeps. Foreground and
 * background stay separate facts; the label is derived from them.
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
import type {
	SessionActivityLabel,
	SessionActivityView,
	SessionAttention,
	SessionBackgroundActivity,
	SessionInfo,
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
): Omit<SessionActivityFacts, "prompts"> => ({
	...(ledger.active ? { run: ledger.active } : {}),
	runs: (ledger.taskRuns ?? []).map(({ cwd: _, restartNote: __, ...run }) => ({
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
	facts: Omit<SessionActivityFacts, "prompts">,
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
	const parts: Omit<SessionActivityView, "label"> = {
		foreground: facts.run ? "working" : "idle",
		background: backgroundOf(facts),
		...(needsYou ? { needsYou } : {}),
	};
	return {
		...parts,
		label: parts.needsYou ? "needs-you" : runningOf(parts),
	};
};

/** A wake naming a run is that run's; one naming only a task is any described run's of it. */
const wokenBy =
	(woke: TaskKey | undefined) =>
	({ key, description }: TaskRunView) =>
		description !== "" &&
		key.taskId === woke?.taskId &&
		(woke.runId === undefined || key.runId === woke.runId);

/** 8.3: the active Run is a wake, named by its waking run's description when known. */
export const wakeRunOf = (
	facts: Pick<SessionActivityFacts, "run" | "runs">,
): SessionInfo["wakeRun"] => {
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

/** One runtime root as the store holds it. */
export interface RootFacts extends Omit<SessionActivityFacts, "prompts"> {
	readonly rootId: string;
	/** The root's child sessions; `running`: its own Run is open. */
	readonly children: readonly {
		readonly id: string;
		readonly running: boolean;
	}[];
}

/** A row's status: the first that holds, in `RootSessionStatusSchema`'s order. */
const statusOf = (
	facts: Omit<SessionActivityFacts, "prompts">,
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

type RunTree = ReturnType<typeof runTree<TaskRunView>>;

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
	// OpenCode runs a subagent as a session and no Task Run, so its turn is the root's work.
	const working = root.children.some(
		({ id, running }) => running && tree.of(id).length === 0,
	);
	const runs = root.runs.map((run) => ({
		...run,
		class: classOf(run, root.servers),
	}));
	return {
		rootId: root.rootId,
		open: runs.filter((run) => run.state !== "ended"),
		ended: runs.filter((run) => run.state === "ended"),
		statuses: Object.fromEntries([
			[root.rootId, working ? "working" : statusOf(root)],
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

/** 8.1 (2734), 5dwwx.35: busy while the session's own Run is active, retry while it is retried. */
export const rowStatus = (
	active: boolean,
	retrying: boolean,
): NonNullable<SessionInfo["status"]> =>
	active ? (retrying ? "retry" : "busy") : "idle";

/**
 * What needs the user shows first, then the last turn's error, then its unread end. What runs is
 * the root message's to say.
 */
export const rowAttention = (row: {
	readonly approvals: number;
	readonly questions: number;
	readonly errored: boolean;
	readonly unread: boolean;
}): Exclude<SessionAttention, "working" | "monitoring"> => {
	if (row.approvals > 0) return "needs-approval";
	if (row.questions > 0) return "needs-reply";
	if (row.errored) return "error";
	return row.unread ? "done-unread" : "idle";
};
