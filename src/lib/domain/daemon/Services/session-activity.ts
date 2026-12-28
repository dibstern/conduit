import {
	Clock,
	Context,
	Effect,
	Layer,
	PubSub,
	Queue,
	type Scope,
	Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import type { EventPayloadMap } from "../../../contracts/stored-event.js";
import {
	type LedgerTaskRun,
	type LedgerView,
	ledgerTask,
	type Task,
	type TaskKey,
} from "../../../provider/run-ledger/run-ledger-model.js";
import type {
	EventDelivery,
	Interests,
} from "../../../server/event-audiences.js";
import {
	deriveSessionActivity,
	deriveSessionTasks,
	type SessionActivityFacts,
	type SessionTasks,
	type TaskRunView,
} from "../../../session/session-activity-view.js";
import { makeSessionCompactions } from "../../../session/session-compactions.js";
import { makeSessionGoals } from "../../../session/session-goals.js";
import { makeSessionLaunchSteps } from "../../../session/session-launch-steps.js";
import { makeSessionRetries } from "../../../session/session-retries.js";
import type {
	BackgroundTask,
	SessionActivityView,
	SessionServer,
} from "../../../shared-types.js";
import { listenerOn } from "../../persistence/Services/port-watcher.js";
import { SessionEventBusTag } from "../../project-services/Services/session-event-bus.js";
import { DaemonEvent, DaemonEventBusTag } from "./daemon-pubsub.js";

/** Session Activity's tasks for a row, with the Stop ask the confirm gate holds. */
export type SessionBackground = SessionTasks & {
	/**
	 * 8.4: a Stop past its deadline waits on the confirm gate. Its snapshot entry and tasks come
	 * from one hand-over; no tasks means the background state is unknown.
	 */
	readonly stopConfirm?: {
		readonly snapshotEntry: number;
		readonly tasks?: readonly BackgroundTask[];
		/** A held close (2897): the gate holds main's end_session step, with or without a turn. */
		readonly step?: "end_session";
	};
};

/**
 * The arm's hand-over beyond tasks: the active Run (8.3), the session's Servers (8.7) and the
 * pending confirm (8.4).
 */
export type LedgerActivity = Pick<
	LedgerView,
	"active" | "servers" | "pendingConfirm" | "taskRuns"
>;

type TaskDisplay = Pick<
	BackgroundTask,
	"detail" | "childSessionId" | "parentTaskId" | "ancestorTaskIds"
> & { readonly firstSeenAt?: number | undefined };

/**
 * hyx7k.1's temporary mapping: a task of today's per-runner snapshot set as the ledger's Task Run
 * view. The ticket that retires the snapshot set deletes it.
 */
const runOf = (
	task: Pick<Task, "key" | "taskType" | "kind" | "description" | "ambient">,
	display: TaskDisplay | undefined,
	since: number,
	checking: boolean,
): TaskRunView => ({
	key: task.key,
	...(display?.parentTaskId === undefined
		? {}
		: { parent: { taskId: display.parentTaskId } }),
	taskType: task.taskType,
	kind: task.kind,
	description: task.description,
	state: "open",
	checking,
	paused: false,
	backgrounded: true,
	ambient: task.ambient,
	openedAt: display?.firstSeenAt ?? since,
	detail: display?.detail,
	childSessionId: display?.childSessionId,
	ancestorTaskIds: display?.ancestorTaskIds,
});

/** A Task Run the ledger holds is the ledger's, beside the display its snapshot carried (hyx7k.4). */
const withDisplay = (
	run: LedgerTaskRun,
	display: TaskDisplay | undefined,
): TaskRunView => ({
	...run,
	detail: display?.detail,
	childSessionId: display?.childSessionId,
	ancestorTaskIds: display?.ancestorTaskIds,
});

/**
 * The open runs: the ledger's open Task Runs, foreground included, as the ledger shows them; then
 * each task of the view no Task Run holds, live or, while Unknown (8.3), the last known list,
 * checking.
 */
const openRunsOf = (
	view: LedgerView["tasks"],
	display: ReadonlyMap<string, TaskDisplay>,
	since: number,
	ledger: LedgerActivity | undefined,
): TaskRunView[] => {
	const runs = (ledger?.taskRuns ?? []).filter(({ state }) => state === "open");
	const listed =
		view.tag === "none"
			? []
			: view.tag === "live"
				? view.tasks
				: (view.stale ?? []);
	return [
		...runs.map((run) => withDisplay(run, display.get(run.key.taskId))),
		...listed
			.filter(
				({ key }) =>
					!runs.some(
						(run) =>
							run.key.taskId === key.taskId && run.key.runId === key.runId,
					),
			)
			.map((task) =>
				runOf(
					task,
					display.get(task.key.taskId),
					since,
					view.tag === "unknown",
				),
			),
	];
};

/**
 * The snapshot set's own tasks, and the ledger's ended Task Runs. An entry the ledger holds as a
 * Task Run is the ledger's (hyx7k.4).
 */
const listedAndEnded = (
	tasks: EventPayloadMap["evidence.tasks_snapshot"]["tasks"],
	ledger: LedgerActivity | undefined,
	display: ReadonlyMap<string, TaskDisplay>,
	since: number,
) => {
	const taskRuns = ledger?.taskRuns ?? [];
	const held = new Set(taskRuns.map(({ key }) => key.taskId));
	return {
		listed: tasks
			.filter(({ key }) => key.runId === undefined && !held.has(key.taskId))
			.map((task) =>
				runOf(ledgerTask(task), display.get(task.key.taskId), since, false),
			),
		ended: taskRuns
			.filter((run) => run.state === "ended")
			.map((run) => withDisplay(run, display.get(run.key.taskId))),
	};
};

/**
 * The session's runs: the view's open runs, each remembered task the view no longer lists by name,
 * ended, then the ledger's ended Task Runs. `seen` keeps each named task's last run past its last
 * listing, for snapshot tasks only: Claude's empty snapshot lands before the notification that
 * wakes it (8.3). A Task Run's state is the ledger's alone.
 */
const runsOf = (
	open: readonly TaskRunView[],
	listed: readonly TaskRunView[],
	ended: readonly TaskRunView[],
	remembered: ReadonlyMap<string, TaskRunView> = new Map(),
) => {
	const seen = new Map([
		...remembered,
		...[...open, ...listed].flatMap((run) =>
			run.key.runId === undefined && run.description
				? [[run.key.taskId, run] as const]
				: [],
		),
	]);
	// A listed run without a description keeps its task's remembered name for a wake (8.3).
	const named = new Set(
		[...open, ...ended].flatMap((run) =>
			run.description ? [run.key.taskId] : [],
		),
	);
	return {
		seen,
		runs: [
			...open,
			...[...seen.values()]
				.filter((run) => !named.has(run.key.taskId))
				.map((run) => ({ ...run, state: "ended" as const, checking: false })),
			...ended,
		],
	};
};

/**
 * 8.1: each session's background tasks as the Run Ledger's arm last committed its tasks view, with
 * the display its latest snapshot carried. A reader's copy: the ledger decides, this only shows.
 */
function makeLedgerTasks(changed: (sessionId: string) => void) {
	const views = new Map<
		string,
		{
			readonly view: LedgerView["tasks"];
			readonly display: ReadonlyMap<string, TaskDisplay>;
			readonly since: number;
			readonly ledger: LedgerActivity | undefined;
			/**
			 * Each named task's last run by id, kept past its last listing: Claude's empty snapshot
			 * lands before the notification that wakes it (8.3).
			 */
			readonly seen: ReadonlyMap<string, TaskRunView>;
			/** The view's open runs, then each seen run it no longer lists, ended. */
			readonly runs: readonly TaskRunView[];
		}
	>();
	const wakeOf = (ledger: LedgerActivity | undefined) =>
		ledger?.active?.origin !== "wake"
			? undefined
			: ledger.active.wakeTask
				? { task: ledger.active.wakeTask }
				: ({} as { readonly task?: TaskKey });
	const serversOf = (ledger: LedgerActivity | undefined) => [
		...(ledger?.servers?.values() ?? []),
	];
	const taskIds = (view: LedgerView["tasks"] | undefined) =>
		view?.tag === "live" ? view.tasks.map((task) => task.key.taskId) : [];
	/** Session Activity's input: the session's runs, its servers and the ledger's active Run. */
	const factsOf = (
		entry: ReturnType<typeof views.get>,
	): SessionActivityFacts => ({
		...(entry?.ledger?.active ? { run: entry.ledger.active } : {}),
		runs: entry?.runs ?? [],
		...(entry?.view.tag === "unknown" ? { listUnknown: true as const } : {}),
		servers: serversOf(entry?.ledger),
		prompts: { approvals: 0, questions: 0 },
	});
	// Sessions whose Stop is past its deadline and waiting on the confirm gate (U2, row 213).
	const held = new Set<string>();
	return {
		/** U2 holds a Stop past its deadline until the gate answers; the release lifts the ask. */
		holdStop(sessionId: string): () => void {
			held.add(sessionId);
			changed(sessionId);
			return () => {
				if (held.delete(sessionId)) changed(sessionId);
			};
		},
		/** The arm's committed view, and for a snapshot its tasks; true when what shows moved. */
		publish(
			sessionId: string,
			view: LedgerView["tasks"],
			snapshot?: {
				readonly tasks: EventPayloadMap["evidence.tasks_snapshot"]["tasks"];
				readonly at: number;
			},
			ledger?: LedgerActivity,
		): boolean {
			const previous = views.get(sessionId);
			const display = snapshot
				? new Map(
						snapshot.tasks.map(
							({
								key,
								taskType,
								subagentType,
								description,
								ambient,
								cwd: _cwd,
								...display
							}) => [
								key.taskId,
								{ ...display, firstSeenAt: display.firstSeenAt ?? snapshot.at },
							],
						),
					)
				: (previous?.display ?? new Map<string, TaskDisplay>());
			const since =
				previous &&
				taskIds(previous.view).join("\u0000") === taskIds(view).join("\u0000")
					? previous.since
					: (snapshot?.at ?? Date.now());
			const open = openRunsOf(view, display, since, ledger);
			const { listed, ended } = listedAndEnded(
				snapshot?.tasks ?? [],
				ledger,
				display,
				since,
			);
			const next = {
				view,
				display,
				since,
				ledger,
				...runsOf(open, listed, ended, previous?.seen),
			};
			views.set(sessionId, next);
			// A session not yet handed over shows no tasks, so a restart's first hand-over of none moves
			// nothing and announces nothing.
			const shown = (entry: typeof previous) => {
				const ledger = entry?.ledger;
				return JSON.stringify([
					entry?.view ?? { tag: "none" },
					[...(entry?.display ?? [])],
					ledger?.active?.origin,
					wakeOf(ledger),
					serversOf(ledger),
					ledger?.pendingConfirm?.snapshotEntry,
					ledger?.taskRuns,
				]);
			};
			const moved = shown(previous) !== shown(next);
			if (moved) changed(sessionId);
			return moved;
		},
		backgroundOf(sessionId: string): SessionBackground | undefined {
			const entry = views.get(sessionId);
			const tasks = entry && deriveSessionTasks(factsOf(entry));
			if (entry === undefined || tasks === undefined) return undefined;
			// 8.4: the ask shows while U2 holds the Stop on a pending confirm, or while the gate holds
			// an end_session step, which waits with no turn (CONTRACT.md 2875-2899).
			const pending = entry.ledger?.pendingConfirm;
			const closing = pending?.step === "end_session";
			const asking =
				held.has(sessionId) || closing ? pending?.snapshotEntry : undefined;
			if (asking === undefined || entry.view.tag === "none") return tasks;
			// 8.3: while unknown the ask carries no tasks.
			return {
				...tasks,
				stopConfirm: {
					snapshotEntry: asking,
					...(entry.view.tag === "live" ? { tasks: tasks.tasks } : {}),
					...(closing ? { step: "end_session" as const } : {}),
				},
			};
		},
		/**
		 * 8.1 (2734): what the session is doing, read only from the ledger's hand-over, the goal
		 * tracker's phase and the row's open prompts. `open`: the rows' snapshot says the session
		 * has an open Run (`openRuns`): the ledger's committed active Run, read before its hand-over
		 * arrives (a restart, a first touch), or a subagent child's own run record.
		 */
		activityOf(
			sessionId: string,
			prompts: { readonly approvals: number; readonly questions: number },
			goal?: SessionActivityView["goal"],
			open?: boolean,
		): SessionActivityView {
			const facts = factsOf(views.get(sessionId));
			return deriveSessionActivity({
				...facts,
				...(facts.run || !open ? {} : { run: { origin: "input" } }),
				prompts,
				...(goal ? { goal } : {}),
			});
		},
		/** 8.7: the ledger's Servers, each with the Preview Gate's link while the gate serves it. */
		serversOf(
			sessionId: string,
			gateUrls: ReadonlyMap<number, string>,
		): readonly SessionServer[] {
			return serversOf(views.get(sessionId)?.ledger).map(
				({ key, command, cwd, taskKey, source, role }) => {
					const gateUrl = gateUrls.get(key.port);
					return {
						port: key.port,
						pid: key.pid,
						startedAt: key.startedAt,
						command,
						cwd,
						...(taskKey === undefined ? {} : { taskId: taskKey.taskId }),
						source,
						role,
						...(gateUrl === undefined ? {} : { gateUrl }),
					};
				},
			);
		},
		/** Every session's live server ports, for the Preview Gate. */
		ports(): ReadonlyMap<number, string> {
			return new Map(
				[...views].flatMap(([sessionId, { ledger }]) =>
					serversOf(ledger).map(({ key }) => [key.port, sessionId] as const),
				),
			);
		},
		/** 8.3, 8.7: tasks live or unknown, or a live server, may still act. */
		hasLiveWork(sessionId: string): boolean {
			const entry = views.get(sessionId);
			return (
				(entry?.view.tag ?? "none") !== "none" ||
				serversOf(entry?.ledger).length > 0
			);
		},
		/** The live task ids and since when that set has held; undefined while unknown or unread. */
		liveListOf(
			sessionId: string,
		):
			| { readonly taskIds: ReadonlySet<string>; readonly since: number }
			| undefined {
			const entry = views.get(sessionId);
			if (entry === undefined || entry.view.tag === "unknown") return undefined;
			return { taskIds: new Set(taskIds(entry.view)), since: entry.since };
		},
	};
}

/**
 * The sessions with an open Run: the one rule for busy (5dwwx.35; CONTRACT.md 8.1 2734). That is
 * the Run Ledger's active Run, which commitLedger alone writes, or a subagent child's own open run
 * record. The provider opens such a child's Run itself (its prompt's run.started), so the child's
 * ledger never holds it: a Claude child's ends with its Task Run in the parent's ledger (8.3), and
 * until then that record is the child's foreground (82tn.68). Read with the rows, in their
 * snapshot; nothing is kept.
 */
export const openRuns = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<{ session_id: string }>`
		SELECT session_id FROM run_ledger_sessions WHERE active_run_id IS NOT NULL
		UNION SELECT run.session_id FROM provider_runs run
		JOIN sessions s ON s.id = run.session_id
		WHERE run.status IN ('pending', 'running')
			AND s.parent_id IS NOT NULL AND s.side_thread = 0`;
	return new Set(rows.map(({ session_id }) => session_id));
});

export interface SessionActivity {
	readonly background: ReturnType<typeof makeLedgerTasks>;
	readonly compactions: ReturnType<typeof makeSessionCompactions>;
	readonly retries: ReturnType<typeof makeSessionRetries>;
	/** 8.1: each session's goal tracker, whose phase rides its row. */
	readonly goals: ReturnType<typeof makeSessionGoals>;
	/** Each preparing session's Git steps; Session Launch reports them, its row carries them. */
	readonly launches: ReturnType<typeof makeSessionLaunchSteps>;
	/**
	 * Each server port the Preview Gate serves, to its https link; the gate is its one writer, and a
	 * write re-sends the rows of the session serving that port.
	 */
	readonly gateUrls: Map<number, string>;
	/** Called for each session whose rows a gate link moved; the daemon's announce adds itself. */
	readonly onServersMoved: Set<(sessionId: string) => void>;
	readonly hintDismissals: Map<string, number>;
	/**
	 * Counts the caller's tab as viewing the session until its scope closes: the daemon's one
	 * record of viewers, as t3code keeps one server-wide subscriber map whose entries leave with
	 * their scope (apps/server/src/orchestration-v2/CommandOutputHub.ts:170-191).
	 */
	readonly view: (sessionId: string) => Effect.Effect<void, never, Scope.Scope>;
	readonly hasViewers: (sessionId: string) => boolean;
	/**
	 * Records the session a tab picked last in a project, the fallback for a request naming
	 * none, and selects it on the tab's socket (or the socket it picked on before).
	 */
	readonly selectSession: (
		projectId: string,
		tabId: string,
		sessionId: string,
		delivery: EventDelivery | undefined,
	) => void;
	readonly selectedSession: (
		projectId: string,
		tabId: string,
	) => string | undefined;
	/** Drops a project's picks; its generation calls this as it closes. */
	readonly forgetProject: (projectId: string) => void;
	readonly connectionInterests: Map<EventDelivery, Interests>;
	readonly watchInterests: (delivery: EventDelivery) => () => void;
	readonly changed: (sessionId: string) => void;
	readonly subscribe: Effect.Effect<Stream.Stream<string>, never, Scope.Scope>;
}

export class SessionActivityTag extends Context.Service<
	SessionActivityTag,
	SessionActivity
>()("SessionActivity") {}

/**
 * The listener on `port` while the Run Ledger lists it as one of `sessionId`'s Servers and its
 * ServerKey still matches, so a port another process took after the Server exited reads as none.
 * The one live-Server read the Preview Gate and the session network policy share.
 */
export const liveServerOn = (
	activity: SessionActivity,
	sessionId: string,
	port: number,
) =>
	Effect.gen(function* () {
		const entry = activity.background
			.serversOf(sessionId, activity.gateUrls)
			.find((server) => server.port === port);
		if (entry === undefined) return undefined;
		const live = yield* listenerOn(port).pipe(
			Effect.orElseSucceed(() => undefined),
		);
		return live?.server.pid === entry.pid &&
			live.server.startedAt === entry.startedAt
			? live
			: undefined;
	});

/** Daemon-owned transient state; project services only borrow its readers and writers. */
export const makeSessionActivity: Effect.Effect<SessionActivity> = Effect.gen(
	function* () {
		const changes = yield* PubSub.unbounded<string>();
		const changed = (sessionId: string): void => {
			PubSub.publishUnsafe(changes, sessionId);
		};
		const compactions = makeSessionCompactions();
		const retries = makeSessionRetries();
		const goals = makeSessionGoals();
		const launches = makeSessionLaunchSteps();
		const announce =
			<A extends unknown[]>(move: (sessionId: string, ...rest: A) => boolean) =>
			(sessionId: string, ...rest: A): boolean => {
				const moved = move(sessionId, ...rest);
				if (moved) changed(sessionId);
				return moved;
			};
		const connectionInterests = new Map<EventDelivery, Interests>();
		const viewers = new Map<string, number>();
		const picks = new Map<
			string,
			Map<
				string,
				{
					readonly sessionId: string;
					readonly delivery: EventDelivery | undefined;
					readonly release: () => void;
				}
			>
		>();
		const countViewer = (sessionId: string, by: 1 | -1) => {
			const count = (viewers.get(sessionId) ?? 0) + by;
			if (count > 0) viewers.set(sessionId, count);
			else viewers.delete(sessionId);
			changed(sessionId);
		};
		// Existing hint consumers mutate a Map. Keep that interface while ensuring
		// dismissals and resets notify readers just like the other activity state.
		const hintDismissals = new (class extends Map<string, number> {
			override set(sessionId: string, generation: number): this {
				const moved = this.get(sessionId) !== generation;
				super.set(sessionId, generation);
				if (moved) changed(sessionId);
				return this;
			}

			override delete(sessionId: string): boolean {
				const moved = super.delete(sessionId);
				if (moved) changed(sessionId);
				return moved;
			}

			override clear(): void {
				const sessions = [...this.keys()];
				super.clear();
				for (const sessionId of sessions) changed(sessionId);
			}
		})();
		const background = makeLedgerTasks(changed);
		const onServersMoved = new Set<(sessionId: string) => void>();
		const gateMoved = (port: number) => {
			const sessionId = background.ports().get(port);
			if (sessionId === undefined) return;
			changed(sessionId);
			for (const moved of onServersMoved) moved(sessionId);
		};
		const gateUrls = new (class extends Map<number, string> {
			override set(port: number, url: string): this {
				const moved = this.get(port) !== url;
				super.set(port, url);
				if (moved) gateMoved(port);
				return this;
			}

			override delete(port: number): boolean {
				const moved = super.delete(port);
				if (moved) gateMoved(port);
				return moved;
			}
		})();
		return {
			background,
			compactions: {
				...compactions,
				observe: (events) => {
					const moved = compactions.observe(events);
					for (const sessionId of moved) changed(sessionId);
					return moved;
				},
			},
			retries: {
				...retries,
				observe: (events) => {
					const moved = retries.observe(events);
					for (const sessionId of moved) changed(sessionId);
					return moved;
				},
			},
			launches: {
				stepsOf: launches.stepsOf,
				report: announce(launches.report),
				drop: announce(launches.drop),
			},
			goals: {
				phaseOf: goals.phaseOf,
				request: announce(goals.request),
				drop: announce(goals.drop),
				sends: (sessionId, views) => {
					const sent = goals.sends(sessionId, views);
					if (sent.moved) changed(sessionId);
					return sent;
				},
				observe: (events) => {
					const moved = goals.observe(events);
					for (const sessionId of moved) changed(sessionId);
					return moved;
				},
			},
			gateUrls,
			onServersMoved,
			hintDismissals,
			view: (sessionId) =>
				Effect.acquireRelease(
					Effect.sync(() => countViewer(sessionId, 1)),
					() => Effect.sync(() => countViewer(sessionId, -1)),
				),
			hasViewers: (sessionId) => viewers.has(sessionId),
			selectSession: (projectId, tabId, sessionId, delivery) => {
				const tabs = picks.get(projectId) ?? new Map();
				picks.set(projectId, tabs);
				const previous = tabs.get(tabId);
				const socket = delivery ?? previous?.delivery;
				const release =
					socket?.setClientSession(tabId, sessionId, projectId) ?? (() => {});
				previous?.release();
				tabs.set(tabId, { sessionId, delivery: socket, release });
			},
			selectedSession: (projectId, tabId) =>
				picks.get(projectId)?.get(tabId)?.sessionId,
			forgetProject: (projectId) => {
				for (const { release } of picks.get(projectId)?.values() ?? [])
					release();
				picks.delete(projectId);
			},
			connectionInterests,
			watchInterests: (delivery) => {
				const update = () => {
					const interests = delivery.interests;
					if (interests.sessions.size === 0 && interests.projects.size === 0)
						connectionInterests.delete(delivery);
					else connectionInterests.set(delivery, interests);
				};
				update();
				const release = delivery.onChange(update);
				return () => {
					release();
					connectionInterests.delete(delivery);
				};
			},
			changed,
			subscribe: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
		} satisfies SessionActivity;
	},
);

/** Wake on changes, coalescing a burst into one leading and one trailing refresh. */
export const SessionActivityDaemonLive = Layer.effect(
	SessionActivityTag,
	Effect.gen(function* () {
		const activity = yield* makeSessionActivity;
		const bus = yield* DaemonEventBusTag;
		const advances = yield* (yield* SessionEventBusTag).subscribeAdvances();
		const changes = yield* activity.subscribe;
		const pending = yield* Effect.acquireRelease(
			Queue.sliding<void>(1),
			Queue.shutdown,
		);
		yield* changes.pipe(
			Stream.runForEach(() => Queue.offer(pending, undefined)),
			Effect.forkScoped,
		);
		// Search also follows session changes that leave the sidebar unchanged.
		yield* advances.pipe(
			Stream.filter(
				(advance) =>
					advance.dropped === true ||
					advance.collections.includes("sessions") ||
					advance.collections.includes("sidebar"),
			),
			Stream.runForEach(() => Queue.offer(pending, undefined)),
			Effect.forkScoped,
		);
		yield* Effect.gen(function* () {
			let lastPublished = Number.NEGATIVE_INFINITY;
			while (true) {
				yield* Queue.take(pending);
				const now = yield* Clock.currentTimeMillis;
				const delay = lastPublished + 1000 - now;
				if (delay > 0) yield* Effect.sleep(delay);
				// Everything received during the wait is represented by this read.
				yield* Queue.clear(pending);
				yield* PubSub.publish(bus, DaemonEvent.DaemonSessionsChanged());
				lastPublished = yield* Clock.currentTimeMillis;
			}
		}).pipe(Effect.forkScoped);
		return activity;
	}),
);
