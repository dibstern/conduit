/** A task its provider lists as live. */
export interface ListedTask {
	readonly id: string;
	readonly type: string;
	readonly description: string;
	/** When the runner first saw it listed: the runner outlives server restarts, and the SDK gives no start time. */
	readonly firstSeenAt: number;
	/** The provider's: still live, but nothing waits on it. */
	readonly ambient?: true;
}

/** What the runner learned of one task from its provider's messages. */
export interface TaskFact {
	readonly toolUseId: string;
	readonly childSessionId?: string;
	readonly parentMessageId?: string;
	readonly description?: string;
	readonly subagentType?: string;
	readonly workflowName?: string;
	/** The task that started this one, for a task started inside an agent. */
	readonly parentTaskId?: string;
	/** Epoch ms when the runner first saw the task start: a running task's clock. */
	readonly startedAt?: number;
	readonly pausedAt?: number | null;
	readonly pausedMs?: number;
	/** The task runs on in the background, so its tool's result is a launch receipt. */
	readonly background?: true;
	/** The task's terminal report, independent of transcript read success. */
	readonly outcome?: "completed" | "error" | "interrupted";
	readonly failureMessage?: string;
}

/** A task's status report, as far as its pause clock needs it. */
export interface TaskStatusReport {
	readonly status?: string | undefined;
	/** The provider's own paused total, which supersedes the runner's count. */
	readonly totalPausedMs?: number | undefined;
	readonly endTime?: number | undefined;
	readonly ended: boolean;
}

export interface PauseClock {
	readonly pausedAt: number | null;
	readonly pausedMs: number;
}

/**
 * One query's tasks, for its session. A query starts on a fresh record unless a rebind keeps its
 * controller, so nothing one query learned reaches the next.
 */
export interface QueryTasks {
	readonly facts: Map<string, TaskFact>;
	/** The provider's live list in this query; undefined until it lists, and once it ended. */
	readonly listed: readonly ListedTask[] | undefined;
	list(tasks: readonly ListedTask[]): void;
	/** A replacing query starts on this record: it lists nothing yet. */
	begin(): void;
	/** Its query ended: it holds nothing. Only a list changes which tasks it lists. */
	end(): void;
	/** Listed once and no longer: its provider dropped it, finished or not. */
	readonly delisted: (taskId: string) => boolean;
	/** A pause starts its clock once; a resume or an end adds the pause to the total. */
	clockPause(taskId: string, report: TaskStatusReport, now: number): PauseClock;
}

/**
 * The idle exit's rule, from kind and the ambient flag alone: does this task still need the
 * runner process? Monitors and ambient tasks never do. Any other may: a serving shell holds the
 * process, since the runner cannot see the servers linked to it.
 */
export function needsProcess(task: ListedTask): boolean {
	return !task.ambient && task.type !== "monitor";
}

/** One query's record. The table applies each write through `change`. */
function makeQueryTasks(change: (apply: () => void) => void): QueryTasks {
	const facts = new Map<string, TaskFact>();
	const everListed = new Set<string>();
	let last: readonly ListedTask[] = [];
	let phase: "started" | "listed" | "ended" = "started";
	return {
		facts,
		get listed() {
			return phase === "listed" ? last : undefined;
		},
		list: (next) =>
			change(() => {
				last = next;
				phase = "listed";
				for (const task of next) everListed.add(task.id);
			}),
		begin: () =>
			change(() => {
				phase = "started";
			}),
		end: () =>
			change(() => {
				phase = "ended";
			}),
		delisted: (taskId) =>
			everListed.has(taskId) && !last.some((task) => task.id === taskId),
		clockPause(taskId, report, now) {
			const fact = facts.get(taskId);
			const clock = pauseClock(report, now, fact);
			if (fact) facts.set(taskId, { ...fact, ...clock });
			return clock;
		},
	};
}

/**
 * The runner's one table of its provider's task facts: per session, every query's record, oldest
 * first. Kept for the process lifetime; only each session's current record is live. The payload
 * writes it; the idle exit reads `held` and `heldAt`.
 */
export function makeRunnerTaskTable() {
	const sessions = new Map<string, QueryTasks[]>();
	// A replaced query's lists may no longer hold: unknown until the runner publishes a set (8.3).
	let unknown = false;
	let heldAt = 0;
	const held = () =>
		unknown ||
		[...sessions.values()].some((records) =>
			records.at(-1)?.listed?.some(needsProcess),
		);
	const change = (apply: () => void) => {
		const wasHeld = held();
		apply();
		// A change that needs nothing after one that needed nothing is not activity.
		if (wasHeld || held()) heldAt = Date.now();
	};
	const open = (sessionId: string): QueryTasks => {
		const tasks = makeQueryTasks(change);
		sessions.set(sessionId, [...(sessions.get(sessionId) ?? []), tasks]);
		return tasks;
	};
	return {
		/** A new query's record for the session, which becomes its current one. */
		open,
		/** The session's current record, opening its first. */
		session: (sessionId: string) =>
			sessions.get(sessionId)?.at(-1) ?? open(sessionId),
		/** Lists stop counting until the runner publishes a task set. */
		markListsUnknown() {
			unknown = true;
		},
		/** The runner published a task set: lists count again, as each snapshot settled main's idle. */
		markListsKnown: () =>
			change(() => {
				unknown = false;
			}),
		/** Does anything still need this process? */
		get held() {
			return held();
		},
		/** When a change last kept, or stopped, the process being needed. */
		get heldAt() {
			return heldAt;
		},
	};
}

export type RunnerTaskTable = ReturnType<typeof makeRunnerTaskTable>;

/** A pause starts its clock once; a resume or an end adds the pause to the total. */
export function pauseClock(
	report: TaskStatusReport,
	now: number,
	{ pausedAt = null, pausedMs: knownPausedMs }: Partial<PauseClock> = {},
): PauseClock {
	const pausedMs = report.totalPausedMs ?? knownPausedMs ?? 0;
	if (report.status === "paused")
		return { pausedAt: pausedAt ?? now, pausedMs };
	if (!report.ended && report.status !== "running")
		return { pausedAt, pausedMs };
	// Adds the pause that just ended, unless the provider's own total already counts it.
	return {
		pausedAt: null,
		pausedMs:
			report.totalPausedMs !== undefined || pausedAt === null
				? pausedMs
				: pausedMs + Math.max(0, (report.endTime ?? now) - pausedAt),
	};
}
