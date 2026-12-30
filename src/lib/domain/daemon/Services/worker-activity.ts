import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import type { WorkerActivity as Activity } from "../../../contracts/ws-rpc.js";
import { PersistenceStore } from "../../../persistence/effect/live.js";
import { LocalPtyServiceTag } from "../../project-services/Services/terminal-service.js";
import { EnvironmentAccessTag } from "../Layers/environment-access-layer.js";
import { KeepAwakeTag } from "../Layers/keep-awake-layer.js";
import type { AccountDirectory } from "./account-directory.js";
import { Admission } from "./admission.js";
import { DaemonTurns } from "./daemon-turns.js";
import type { InstanceManagerStateTag } from "./instance-manager-service.js";
import { getInstances } from "./instance-manager-service.js";
import { OpenCodeInstancesTag } from "./opencode-instances-service.js";
import {
	allProjects,
	type ProjectRegistryTag,
} from "./project-registry-service.js";
import { openRuns, SessionActivityTag } from "./session-activity.js";

/** A part that cannot answer in this time is reported as missing, never as idle. */
const READ_TIMEOUT = "5 seconds";

/** What the daemon is doing now, for a scheduler deciding whether its machine may stop. */
export class WorkerActivity extends Context.Service<
	WorkerActivity,
	{
		readonly snapshot: Effect.Effect<Activity>;
		/** Work that may leave no stored event, such as a terminal, was started. */
		readonly touched: () => void;
	}
>()("WorkerActivity") {}

type Counts = Activity["counts"];

const UNREAD = {
	running: null,
	queued: null,
	background: null,
	goals: null,
	questions: null,
	approvals: null,
	scheduledResumes: null,
} satisfies Partial<Counts>;

const sessionCounts = (withLiveWork: () => readonly string[]) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [counts] = yield* sql<
			Record<Exclude<keyof typeof UNREAD, "running" | "background">, number>
		>`SELECT
			(SELECT COUNT(*) FROM pending_inputs WHERE state IN ('queued', 'steering')) AS queued,
			(SELECT COUNT(*) FROM sessions
				WHERE json_extract(goal_state, '$.goal') IS NOT NULL
					AND json_extract(goal_state, '$.pausedReason') IS NULL
					AND json_extract(goal_state, '$.limit') IS NULL) AS goals,
			(SELECT COUNT(*) FROM pending_approvals
				WHERE status = 'pending' AND type = 'question') AS questions,
			(SELECT COUNT(*) FROM pending_approvals
				WHERE status = 'pending' AND type = 'permission') AS approvals,
			(SELECT COUNT(*) FROM sessions
				WHERE json_extract(limit_recovery, '$.scheduledAt') IS NOT NULL
					AND NOT json_extract(limit_recovery, '$.continued')) AS "scheduledResumes"`;
		if (!counts) return yield* Effect.die("The session counts had no row");
		const running = yield* openRuns;
		const open = yield* sql<{ session_id: string }>`
			SELECT session_id FROM run_ledger_sessions WHERE state = 'Open'`;
		const preparing = yield* sql<{ id: string }>`
			SELECT id FROM sessions
			WHERE (launch_started_at IS NOT NULL AND launch_ready_at IS NULL)
				OR json_extract(new_worktree, '$.state') IN ('pending', 'creating')`;
		const background = new Set(
			[
				...open.map(({ session_id }) => session_id),
				...preparing.map(({ id }) => id),
				...withLiveWork(),
			].filter((id) => !running.has(id)),
		);
		return { ...counts, running: running.size, background: background.size };
	});

const lastEvent = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const [row] = yield* sql<{ sequence: number }>`
		SELECT COALESCE(MAX(sequence), 0) AS sequence FROM events`;
	return row?.sequence;
});

/**
 * Terminals hosted by the daemon, then those of each OpenCode server it runs.
 * A server that is up but not answering fails the read, since it may hold one.
 */
const liveTerminals = Effect.gen(function* () {
	const hosted = yield* LocalPtyServiceTag;
	const openCode = yield* OpenCodeInstancesTag;
	const live = new Set(
		(yield* hosted.list("", true))
			.filter(({ status }) => status !== "exited")
			.map(({ id }) => id),
	);
	const servers = (yield* getInstances).filter(
		({ managed, status }) => managed && status !== "stopped",
	);
	const projects = servers.length > 0 ? yield* allProjects : [];
	yield* Effect.forEach(
		servers.flatMap(({ id }) =>
			projects.flatMap(({ folders }) =>
				folders.map((directory) => ({ id, directory })),
			),
		),
		({ id, directory }) =>
			Effect.gen(function* () {
				const client = yield* Effect.fromOption(
					yield* openCode.useIfRunning(id, directory),
				);
				for (const pty of yield* Effect.tryPromise(() => client.pty.list()))
					if (pty["status"] !== "exited") live.add(String(pty["id"]));
			}).pipe(Effect.scoped),
		{ concurrency: 4, discard: true },
	);
	return live.size;
});

const managedProcesses = Effect.map(
	getInstances,
	(instances) =>
		instances.filter(({ managed, status }) => managed && status !== "stopped")
			.length,
);

/** The counts that keep the machine up. The others are reported only. */
const blocks = ({
	managedProcesses: _processes,
	scheduledResumes: _resumes,
	...blocking
}: Counts) => Object.values(blocking).some((count) => count !== 0);

export const WorkerActivityLive = Layer.effect(
	WorkerActivity,
	Effect.gen(function* () {
		const admission = yield* Admission;
		const turns = yield* DaemonTurns;
		const sessions = yield* SessionActivityTag;
		const keepAwake = yield* KeepAwakeTag;
		const environment = yield* EnvironmentAccessTag;
		const store = yield* PersistenceStore;
		const context = yield* Effect.context<
			| AccountDirectory
			| InstanceManagerStateTag
			| LocalPtyServiceTag
			| OpenCodeInstancesTag
			| ProjectRegistryTag
		>();
		let touches = 0;
		let idle: { readonly mark: string; readonly since: number } | undefined;

		/** The answer, or null with a warning when the part fails or is too slow. */
		const report = <A, E>(name: string, read: Effect.Effect<A, E>) =>
			read.pipe(
				Effect.timeout(READ_TIMEOUT),
				Effect.catchCause((cause) =>
					Effect.logWarning(`Activity could not read ${name}`, cause).pipe(
						Effect.as(null),
					),
				),
			);
		const starting = () => admission.starting() + turns.heldPermits();
		// Moves whenever anything starts, ends or is said.
		const mark = report(
			"events",
			lastEvent.pipe(
				Effect.provideContext(store),
				Effect.map((sequence) => `${touches}:${sequence}`),
			),
		);

		const snapshot = Effect.gen(function* () {
			const before = yield* mark;
			// Read before the store, so a start landing meanwhile is counted at least once.
			const startingBefore = starting();
			const [stored, terminals, processes, awake, environmentId] =
				yield* Effect.all(
					[
						report(
							"sessions",
							sessionCounts(() =>
								sessions.background.sessionsWithLiveWork(),
							).pipe(Effect.provideContext(store)),
						),
						report(
							"terminals",
							liveTerminals.pipe(Effect.provideContext(context)),
						),
						report(
							"managed processes",
							managedProcesses.pipe(Effect.provideContext(context)),
						),
						report("keep-awake", keepAwake.isActive()),
						report("environment", environment.environmentId),
					],
					{ concurrency: "unbounded" },
				);
			const counts: Counts = {
				...(stored ?? UNREAD),
				starting: Math.max(startingBefore, starting()),
				terminals,
				keepAwake: awake === null ? null : Number(awake),
				managedProcesses: processes,
			};
			const after = yield* mark;
			const observedAt = yield* Clock.currentTimeMillis;
			const complete =
				after !== null &&
				before !== null &&
				environmentId !== null &&
				Object.values(counts).every((count) => count !== null);
			// Work moving between two counts while they were read shows as a moved mark.
			const isIdle = complete && before === after && !blocks(counts);
			if (!isIdle) idle = undefined;
			else if (idle?.mark !== after) idle = { mark: after, since: observedAt };
			return {
				environmentId,
				generation: admission.generation,
				observedAt,
				idleSince: idle?.since ?? null,
				drain: admission.drain(),
				counts,
				complete,
				idle: isIdle,
			};
		});
		return {
			snapshot,
			touched: () => {
				touches += 1;
			},
		};
	}),
);
