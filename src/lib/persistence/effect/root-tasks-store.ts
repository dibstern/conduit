import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { TaskKey } from "../../provider/run-ledger/run-ledger-model.js";
import { runKey } from "../../root-tasks.js";
import {
	ledgerFacts,
	type RootFacts,
	type RunLinks,
} from "../../session/session-activity-view.js";
import { loadLedgerView } from "./run-ledger-store.js";

/**
 * The sessions whose runners and Run Ledgers run `sessionIds`: each itself, or the topmost ancestor
 * it is a child session of. A side thread runs its own; a fork has no parent.
 */
export const runtimeRootsOf = (sessionIds: readonly string[]) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const roots = yield* sql<{ id: string }>`
			WITH RECURSIVE up(id) AS (
				SELECT value FROM json_each(${JSON.stringify(sessionIds)})
				UNION
				SELECT parent.id FROM up
				JOIN sessions child ON child.id = up.id AND child.side_thread = 0
				JOIN sessions parent ON parent.id = child.parent_id
			)
			SELECT id FROM up WHERE NOT EXISTS (
				SELECT 1 FROM sessions child JOIN sessions parent ON parent.id = child.parent_id
				WHERE child.id = up.id AND child.side_thread = 0
			)`;
		return roots.map(({ id }) => id);
	});

export const runtimeRootOf = (sessionId: string) =>
	Effect.map(runtimeRootsOf([sessionId]), ([root]) => root ?? sessionId);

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

interface RunRow {
	readonly root_id: string;
	readonly key: string;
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
	const links = new Map<string, Map<string, Link>>();
	for (const run of runs) {
		const { root_id, detail, launched_in, launched_by } = run;
		const key = runKey(JSON.parse(run.key) as TaskKey);
		const launcher = taskOf.get(launched_in ?? "");
		const child = sessionOf.get(`${root_id} ${key}`);
		const own = links.get(root_id) ?? new Map<string, Link>();
		links.set(root_id, own);
		own.set(key, {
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
 * holds it.
 */
export const loadRunLinks = (rootIds: readonly string[]) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// A fork's copy of the launching row carries the same call id, so the row's session matters.
		const runs = yield* sql.unsafe<RunRow>(
			`${FAMILY}
			SELECT record.session_id AS root_id, json_extract(record.value_json, '$.key') AS key,
				TRIM(COALESCE(
					json_extract(part.metadata, '$.workflowName'),
					json_extract(part.input, '$.command'), json_extract(part.input, '$.raw.command'),
					json_extract(part.input, '$.subagentType'), json_extract(part.input, '$.raw.subagent_type')
				)) AS detail,
				message.session_id AS launched_in, launching.task_run AS launched_by
			FROM run_ledger_records record
			LEFT JOIN message_parts part ON part.type = 'tool'
				AND part.call_id = json_extract(record.value_json, '$.toolCallId')
				AND (record.session_id, (SELECT own.session_id FROM messages own WHERE own.id = part.message_id))
					IN (SELECT root_id, id FROM family)
			LEFT JOIN messages message ON message.id = part.message_id
			LEFT JOIN turns turn ON turn.id = message.turn_id
			LEFT JOIN provider_runs launching ON launching.id = turn.run_id
			WHERE record.session_id IN (SELECT value FROM json_each(?)) AND record.kind = 'taskRun'`,
			[JSON.stringify(rootIds), JSON.stringify(rootIds)],
		);
		if (runs.length === 0) return joinLinks([], []);
		const children = yield* sql.unsafe<ChildRow>(
			`${FAMILY}
			SELECT family.root_id, family.id, run.task_run
			FROM family CROSS JOIN provider_runs run ON run.session_id = family.id
			WHERE run.task_run IS NOT NULL ORDER BY run.requested_at DESC, run.id DESC`,
			[JSON.stringify(rootIds)],
		);
		return joinLinks(runs, children);
	});

/** The child sessions open Task Runs run, whichever of a resumed task's runs is open. */
export const loadOpenTaskChildren = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<{ session_id: string }>`
		WITH open_task(id) AS MATERIALIZED (
			SELECT json_extract(value_json, '$.key.taskId') FROM run_ledger_records
			WHERE kind = 'taskRun' AND json_extract(value_json, '$.state') <> 'Ended'
		)
		SELECT DISTINCT session_id FROM provider_runs
		WHERE task_run IS NOT NULL
			AND json_extract(task_run, '$.taskId') IN (SELECT id FROM open_task)`;
	return new Set(rows.map(({ session_id }) => session_id));
});

/** Each root that exists, with its child sessions. */
const loadFamilies = (rootIds: readonly string[]) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const sessions = yield* sql.unsafe<{
			root_id: string;
			id: string;
			running: number;
		}>(
			`${FAMILY}
			SELECT family.root_id, session.id, EXISTS (
				SELECT 1 FROM provider_runs run
				WHERE run.session_id = session.id AND run.status IN ('pending', 'running')
			) AS running
			FROM family JOIN sessions session ON session.id = family.id ORDER BY session.id`,
			[JSON.stringify(rootIds)],
		);
		const families = new Map<string, RootFacts["children"][number][]>(
			sessions
				.filter(({ id, root_id }) => id === root_id)
				.map(({ id }) => [id, []]),
		);
		for (const { root_id, id, running } of sessions)
			if (id !== root_id)
				families.get(root_id)?.push({ id, running: running === 1 });
		return families;
	});

/** A ledger's record of a server, or of a Task Run that has not ended. */
const OPEN_RECORD = `(record.kind = 'server'
	OR record.kind = 'taskRun' AND json_extract(record.value_json, '$.state') <> 'Ended')`;

/**
 * Those of `families` whose ledger holds something open (a Run, a Task Run or a server) or whose
 * child session runs, which may be an ended Task Run's. The others have no open run and nothing that
 * gives a status, so a list reads no history to say so.
 */
const withOpenWork = (families: ReadonlyMap<string, RootFacts["children"]>) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const ids = JSON.stringify([...families.keys()]);
		const roots = yield* sql<{ id: string }>`
			SELECT ledger.session_id AS id FROM run_ledger_sessions ledger
			WHERE ledger.session_id IN (SELECT value FROM json_each(${ids})) AND (
				ledger.state = 'Open' OR EXISTS (
					SELECT 1 FROM run_ledger_records record
					WHERE record.session_id = ledger.session_id AND ${sql.literal(OPEN_RECORD)}
				)
			)`;
		const working = new Set(roots.map(({ id }) => id));
		for (const [id, children] of families)
			if (children.some(({ running }) => running)) working.add(id);
		return [...working];
	});

/**
 * The runtime roots of `rootIds` that exist, as the store holds them, and the store's version. With
 * `open`, a root with nothing open is given without its ended runs.
 */
export const loadRoots = (
	rootIds: readonly string[],
	which: "all" | "open" = "all",
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		return yield* sql.withTransaction(
			Effect.gen(function* () {
				const [counter] = yield* sql<{ value: number }>`
					SELECT value FROM read_model_counter WHERE id = 1`;
				const families = yield* loadFamilies(rootIds);
				const working =
					which === "all" ? rootIds : yield* withOpenWork(families);
				const links = yield* loadRunLinks(working);
				const ledgers = new Map(
					yield* Effect.forEach(working, (id) =>
						Effect.map(loadLedgerView(id), (ledger) => [id, ledger] as const),
					),
				);
				const roots = [...families].map(([rootId, children]): RootFacts => {
					const ledger = ledgers.get(rootId);
					return {
						...(ledger
							? ledgerFacts(ledger, links.get(rootId) ?? new Map())
							: { runs: [], servers: [] }),
						rootId,
						children,
					};
				});
				return { version: counter?.value ?? 0, roots };
			}),
		);
	});

/** The sessions of these projects that the sidebar lists, or that are among `named`. */
export const sessionsInProjects = (
	projectIds: readonly string[],
	named: "listed" | readonly string[],
) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) => {
		const ids =
			named === "listed"
				? sql`SELECT session_id FROM session_sidebar WHERE row IS NOT NULL`
				: sql`SELECT value FROM json_each(${JSON.stringify(named)})`;
		return Effect.map(
			sql<{ id: string }>`SELECT id FROM sessions
				WHERE id IN (${ids}) AND ${sql.in("project_id", projectIds)}`,
			(rows) => rows.map(({ id }) => id),
		);
	});

/** Every session with something open in its own ledger, or a Run of its own. */
export const openSessionsQuery = `
	SELECT session_id AS id FROM run_ledger_sessions WHERE state = 'Open'
	UNION SELECT record.session_id FROM run_ledger_records record WHERE ${OPEN_RECORD}
	UNION SELECT session_id FROM provider_runs WHERE status IN ('pending', 'running')`;

/**
 * The runtime roots that may have something open, listed or not. It starts from what is open, so the
 * many roots with nothing open are never read.
 */
export const loadOpenRootIds = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const open = yield* sql.unsafe<{ id: string }>(openSessionsQuery);
	return yield* runtimeRootsOf(open.map(({ id }) => id));
});
