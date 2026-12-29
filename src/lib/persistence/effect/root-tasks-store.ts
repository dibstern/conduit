import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { TaskKey } from "../../provider/run-ledger/run-ledger-model.js";
import { runKey } from "../../root-tasks.js";
import {
	ledgerFacts,
	type RootFacts,
	type RunLinks,
} from "../../session/session-activity-view.js";
import type { StoredEvent } from "../events.js";
import { loadLedgerView } from "./run-ledger-store.js";

/**
 * The session whose runner and Run Ledger run this one: itself, or the topmost ancestor it is a
 * child session of. A side thread runs its own; a fork has no parent.
 */
export const runtimeRootOf = (sessionId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [root] = yield* sql<{ id: string }>`
			WITH RECURSIVE up(id, depth) AS (
				SELECT ${sessionId}, 0
				UNION
				SELECT parent.id, up.depth + 1 FROM up
				JOIN sessions child ON child.id = up.id AND child.side_thread = 0
				JOIN sessions parent ON parent.id = child.parent_id
			)
			SELECT id FROM up ORDER BY depth DESC LIMIT 1`;
		return root?.id ?? sessionId;
	});

/**
 * The roots of the bound list with the child sessions their ledgers run. The unary plus, and
 * the CROSS JOIN that starts from here, keep the planner on the parent and session indexes.
 */
const FAMILY = `WITH RECURSIVE family(root_id, id) AS (
	SELECT value, value FROM json_each(?)
	UNION
	SELECT family.root_id, child.id FROM family
	JOIN sessions child ON child.parent_id = family.id AND +child.side_thread = 0
)`;

type Link = RunLinks extends ReadonlyMap<string, infer Value> ? Value : never;
type VersionedLink = Link & { readonly version: number };

interface RunRow {
	readonly root_id: string;
	readonly key: string;
	readonly version: number;
	readonly detail: string | null;
	readonly launched_in: string | null;
	/** The key of the Task Run whose turn holds the launching row. */
	readonly launched_by: string | null;
}
/** A Run of a child session that names the Task Run it is. */
interface ChildRow {
	readonly root_id: string;
	readonly id: string;
	readonly task_run: string;
	readonly version: number;
}

const joinLinks = (
	runs: readonly RunRow[],
	newestFirst: readonly ChildRow[],
) => {
	const children = newestFirst.map((row) => ({
		...row,
		key: JSON.parse(row.task_run) as TaskKey,
	}));
	// A resumed task's session names each of its runs, and was its task's from the first.
	const taskOf = new Map(children.map((child) => [child.id, child]));
	const sessionOf = new Map(
		children.map((child) => [`${child.root_id} ${runKey(child.key)}`, child]),
	);
	const links = new Map<string, Map<string, VersionedLink>>();
	for (const run of runs) {
		const { root_id, version, detail, launched_in, launched_by } = run;
		const key = runKey(JSON.parse(run.key) as TaskKey);
		const launcher = taskOf.get(launched_in ?? "");
		const child = sessionOf.get(`${root_id} ${key}`);
		const own = links.get(root_id) ?? new Map<string, VersionedLink>();
		links.set(root_id, own);
		own.set(key, {
			version: Math.max(
				version,
				...[launcher, child].map((row) => row?.version ?? 0),
			),
			...(detail && { detail }),
			...(launcher && {
				parent: launched_by
					? (JSON.parse(launched_by) as TaskKey)
					: { taskId: launcher.key.taskId },
			}),
			...(child && { childSessionId: child.id }),
		});
	}
	return links;
};

/**
 * What each root's Task Runs show from their own owners, by `runKey`: the detail from the launching
 * tool row, the Child Session from the Run that names the Task Run, and the parent, for a start that
 * named none, from the Run whose turn made that call, or by the session's task alone when no turn
 * holds it. `version` is when any of them, the run's record included, last changed: something learned
 * late is a change to that run. With `open`, only the runs still open.
 */
export const loadRunLinks = (
	rootIds: readonly string[],
	which: "all" | "open" = "all",
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// A fork's copy of the launching row carries the same call id, so the row's session matters.
		const runs = yield* sql.unsafe<RunRow>(
			`${FAMILY}
			SELECT record.session_id AS root_id, json_extract(record.value_json, '$.key') AS key,
				MAX(record.version, COALESCE(part.version, 0)) AS version,
				TRIM(COALESCE(
					json_extract(part.metadata, '$.workflowName'),
					json_extract(part.input, '$.command'), json_extract(part.input, '$.raw.command'),
					json_extract(part.input, '$.subagentType'), json_extract(part.input, '$.raw.subagent_type')
				)) AS detail,
				message.session_id AS launched_in, launching.task_run AS launched_by
			FROM run_ledger_records record
			LEFT JOIN message_parts part ON part.type = 'tool'
				AND part.call_id = json_extract(record.value_json, '$.toolCallId')
				AND EXISTS (
					SELECT 1 FROM messages own
					JOIN family ON family.id = own.session_id
					WHERE own.id = part.message_id AND family.root_id = record.session_id
				)
			LEFT JOIN messages message ON message.id = part.message_id
			LEFT JOIN turns turn ON turn.id = message.turn_id
			LEFT JOIN provider_runs launching ON launching.id = turn.run_id
			WHERE record.session_id IN (SELECT value FROM json_each(?)) AND record.kind = 'taskRun'
				${which === "open" ? "AND json_extract(record.value_json, '$.state') = 'Open'" : ""}`,
			[JSON.stringify(rootIds), JSON.stringify(rootIds)],
		);
		if (runs.length === 0) return joinLinks([], []);
		const children = yield* sql.unsafe<ChildRow>(
			`${FAMILY}
			SELECT family.root_id, family.id, run.task_run, run.version
			FROM family CROSS JOIN provider_runs run ON run.session_id = family.id
			WHERE run.task_run IS NOT NULL ORDER BY run.version DESC`,
			[JSON.stringify(rootIds)],
		);
		return joinLinks(runs, children);
	});

/** `loadRunLinks` for every root with an open run, for the session rows. */
export const loadOpenRunLinks = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const roots = yield* sql<{ session_id: string }>`
		SELECT DISTINCT session_id FROM run_ledger_records
		WHERE kind = 'taskRun' AND json_extract(value_json, '$.state') = 'Open'`;
	return yield* loadRunLinks(
		roots.map(({ session_id }) => session_id),
		"open",
	);
});

/** What can take a launching tool row away. */
const REMOVALS: ReadonlySet<StoredEvent["type"]> = new Set([
	"message.part.removed",
	"message.removed",
	"session.rewind_committed",
	"head.moved",
]);

/**
 * The roots with an open run that one of these events tells more about: its launching tool row, or
 * the Run that names it; or may tell less about, by a removal. The session row shows both, so it is
 * sent again.
 */
export const rootsLearning = (events: readonly StoredEvent[]) =>
	Effect.gen(function* () {
		const sources = events.flatMap(
			({
				type,
				sessionId,
				data,
			}): {
				sessionId: string;
				taskId?: string;
				partId?: string;
				removes?: true;
			}[] => {
				if (REMOVALS.has(type)) return [{ sessionId, removes: true }];
				if (type === "run.started" && data.taskRun)
					return [{ sessionId, taskId: data.taskRun.taskId }];
				return type === "tool.started" ||
					(type === "tool.running" &&
						(data.input || data.metadata?.["workflowName"]))
					? [{ sessionId, partId: data.partId }]
					: [];
			},
		);
		if (sources.length === 0) return [];
		const sql = yield* SqlClient.SqlClient;
		const roots = yield* sql<{ session_id: string }>`
			SELECT DISTINCT record.session_id FROM json_each(${JSON.stringify(sources)}) source
			JOIN sessions session ON session.id = source.value ->> 'sessionId'
			LEFT JOIN message_parts part ON part.id = source.value ->> 'partId'
			JOIN run_ledger_records record ON record.session_id IN (session.id, session.root_id)
				AND record.kind = 'taskRun' AND json_extract(record.value_json, '$.state') = 'Open'
			WHERE json_extract(record.value_json, '$.toolCallId') = part.call_id
				OR json_extract(record.value_json, '$.key.taskId') = source.value ->> 'taskId'
				OR source.value ->> 'removes'`;
		return roots.map(({ session_id }) => session_id);
	});

/** A runtime root and its child sessions; empty when the root is gone. */
const loadFamily = (rootId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const sessions = yield* sql.unsafe<{
			id: string;
			version: number;
			running: number;
		}>(
			`${FAMILY}
			SELECT session.id, session.version, EXISTS (
				SELECT 1 FROM provider_runs run
				WHERE run.session_id = session.id AND run.status IN ('pending', 'running')
			) AS running
			FROM family JOIN sessions session ON session.id = family.id ORDER BY session.id`,
			[JSON.stringify([rootId])],
		);
		return sessions.some(({ id }) => id === rootId)
			? sessions.map((row) => ({ ...row, running: row.running === 1 }))
			: [];
	});

/**
 * When something a run of this root shows was last removed, by the tombstones the store keeps: a
 * launching row with its part or message, or a child session. What is gone names no run, so it
 * counts as a change to each of them. A deleted session's creation says whose child it was; one
 * whose events were trimmed counts as this root's.
 */
const lastRemoval = (rootId: string, after: number) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [removal] = yield* sql.unsafe<{ version: number | null }>(
			`${FAMILY}
			SELECT MAX(version) AS version FROM (
				SELECT version FROM message_tombstones WHERE session_id IN (SELECT id FROM family)
				UNION ALL
				SELECT version FROM message_part_tombstones WHERE session_id IN (SELECT id FROM family)
				UNION ALL
				SELECT version FROM session_sidebar gone
				WHERE row IS NULL AND version > ?
					AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = gone.session_id)
					AND COALESCE((
						SELECT MAX(COALESCE(data ->> 'parentId', '') IN (SELECT id FROM family)) FROM events
						WHERE session_id = gone.session_id AND type = 'session.created'
					), 1)
			)`,
			[JSON.stringify([rootId]), after],
		);
		return removal?.version ?? 0;
	});

/** What a root's Run Ledger holds, each run with the version it last changed at. */
const loadFacts = (
	rootId: string,
	links: ReadonlyMap<string, VersionedLink>,
	removedAt: number,
) =>
	Effect.map(loadLedgerView(rootId), (ledger) => {
		if (!ledger) return { runs: [], servers: [] };
		const facts = ledgerFacts(ledger, links);
		return {
			...facts,
			runs: facts.runs.map((run) => ({
				...run,
				version: Math.max(removedAt, links.get(runKey(run.key))?.version ?? 0),
			})),
		};
	});

/**
 * One runtime root at one store version, or the version alone when the root is gone or nothing it
 * shows can have changed since `after`: every ledger decision and child Run stamps a session row of
 * the root, a detail arrives on the launching tool row alone, and what is removed leaves a tombstone.
 */
export const loadRootFacts = (rootId: string, after?: number) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		return yield* sql.withTransaction(
			Effect.gen(function* () {
				const [counter] = yield* sql<{ value: number }>`
					SELECT value FROM read_model_counter WHERE id = 1`;
				const version = counter?.value ?? 0;
				const sessions = yield* loadFamily(rootId);
				if (sessions.length === 0) return { version };
				const links = (yield* loadRunLinks([rootId])).get(rootId) ?? new Map();
				const removedAt =
					after === undefined ? 0 : yield* lastRemoval(rootId, after);
				const moved = [...sessions, ...links.values(), { version: removedAt }];
				if (after !== undefined && moved.every((row) => row.version <= after))
					return { version };
				const root: RootFacts = {
					...(yield* loadFacts(rootId, links, removedAt)),
					rootId,
					version,
					children: sessions.filter(({ id }) => id !== rootId),
				};
				return { version, root };
			}),
		);
	});
