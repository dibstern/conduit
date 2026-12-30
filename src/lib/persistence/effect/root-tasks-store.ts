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
 * holds it. With `open`, only the runs still open.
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
			WHERE record.session_id IN (SELECT value FROM json_each(?)) AND record.kind = 'taskRun'
				${which === "open" ? "AND json_extract(record.value_json, '$.state') = 'Open'" : ""}`,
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

/** What can take a launching tool row away, which names no run. */
const REMOVALS: ReadonlySet<StoredEvent["type"]> = new Set([
	"message.part.removed",
	"message.removed",
	"session.rewind_committed",
	"head.moved",
]);

/**
 * The roots with an open run that one of these events can change the session row of: a run's own
 * launching tool row, or, for any run of the root, a removal or a session named as a task's, which
 * is the parent of whatever was launched in it. A session that joins or leaves moves its root's row
 * already.
 */
export const rootsLearning = (events: readonly StoredEvent[]) =>
	Effect.gen(function* () {
		const sources = events.flatMap(
			({
				type,
				sessionId,
				data,
			}): { sessionId: string; partId?: string; anyRun?: true }[] => {
				if (REMOVALS.has(type) || (type === "run.started" && data.taskRun))
					return [{ sessionId, anyRun: true }];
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
				OR source.value ->> 'anyRun'`;
		return roots.map(({ session_id }) => session_id);
	});

/** A runtime root and its child sessions; empty when the root is gone. */
const loadFamily = (rootId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const sessions = yield* sql.unsafe<{ id: string; running: number }>(
			`${FAMILY}
			SELECT session.id, EXISTS (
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

/** One runtime root as the store holds it, and the store's version; no root when it is gone. */
export const loadRootFacts = (rootId: string) =>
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
				const ledger = yield* loadLedgerView(rootId);
				const root: RootFacts = {
					...(ledger ? ledgerFacts(ledger, links) : { runs: [], servers: [] }),
					rootId,
					children: sessions.filter(({ id }) => id !== rootId),
				};
				return { version, root };
			}),
		);
	});
