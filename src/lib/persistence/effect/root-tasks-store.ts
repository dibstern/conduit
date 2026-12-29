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

/**
 * What each root's Task Runs show from their own owners, by `runKey`: the detail from the launching
 * tool row, the Child Session from the Run that names the Task Run. `version` is when any of them,
 * the run's record included, last changed: something learned late is a change to that run. With
 * `open`, only the runs still open.
 */
export const loadRunLinks = (
	rootIds: readonly string[],
	which: "all" | "open" = "all",
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const links = new Map<
			string,
			Map<string, Link & { readonly version: number }>
		>();
		// A fork's copy of the launching row carries the same call id, so the row's session matters.
		const runs = yield* sql.unsafe<{
			root_id: string;
			key: string;
			version: number;
			detail: string | null;
		}>(
			`${FAMILY}
			SELECT record.session_id AS root_id, json_extract(record.value_json, '$.key') AS key,
				MAX(record.version, COALESCE(part.version, 0)) AS version,
				TRIM(COALESCE(
					json_extract(part.metadata, '$.workflowName'),
					json_extract(part.input, '$.command'), json_extract(part.input, '$.raw.command'),
					json_extract(part.input, '$.subagentType'), json_extract(part.input, '$.raw.subagent_type')
				)) AS detail
			FROM run_ledger_records record
			LEFT JOIN message_parts part ON part.type = 'tool'
				AND part.call_id = json_extract(record.value_json, '$.toolCallId')
				AND EXISTS (
					SELECT 1 FROM messages message
					JOIN family ON family.id = message.session_id
					WHERE message.id = part.message_id AND family.root_id = record.session_id
				)
			WHERE record.session_id IN (SELECT value FROM json_each(?)) AND record.kind = 'taskRun'
				${which === "open" ? "AND json_extract(record.value_json, '$.state') = 'Open'" : ""}`,
			[JSON.stringify(rootIds), JSON.stringify(rootIds)],
		);
		for (const { root_id, key, version, detail } of runs) {
			const own = links.get(root_id) ?? new Map();
			links.set(root_id, own);
			own.set(runKey(JSON.parse(key) as TaskKey), {
				version,
				...(detail ? { detail } : {}),
			});
		}
		if (links.size === 0) return links;
		const children = yield* sql.unsafe<{
			root_id: string;
			id: string;
			task_run: string;
			version: number;
		}>(
			`${FAMILY}
			SELECT family.root_id, family.id, run.task_run, run.version
			FROM family CROSS JOIN provider_runs run ON run.session_id = family.id
			WHERE run.task_run IS NOT NULL`,
			[JSON.stringify([...links.keys()])],
		);
		for (const { root_id, id, task_run, version } of children) {
			const own = links.get(root_id);
			const key = runKey(JSON.parse(task_run) as TaskKey);
			const run = own?.get(key);
			if (run)
				own?.set(key, {
					...run,
					childSessionId: id,
					version: Math.max(run.version, version),
				});
		}
		return links;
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
 * Whether anything a root shows can have changed since `after`: every ledger decision and child Run
 * stamps a session row of the root, a detail arrives on the launching tool row alone, and a removed
 * session leaves only its tombstone.
 */
const changedSince = (
	after: number,
	rows: readonly { readonly version: number }[],
) =>
	Effect.gen(function* () {
		if (rows.some(({ version }) => version > after)) return true;
		const sql = yield* SqlClient.SqlClient;
		const removed = yield* sql`
			SELECT 1 FROM session_sidebar WHERE row IS NULL AND version > ${after} LIMIT 1`;
		return removed.length > 0;
	});

/** What a root's Run Ledger holds, each run with the version it last changed at. */
const loadFacts = (
	rootId: string,
	links: ReadonlyMap<string, Link & { readonly version: number }>,
) =>
	Effect.map(loadLedgerView(rootId), (ledger) => {
		if (!ledger) return { runs: [], servers: [] };
		const facts = ledgerFacts(ledger, links);
		return {
			...facts,
			runs: facts.runs.map((run) => ({
				...run,
				version: links.get(runKey(run.key))?.version ?? 0,
			})),
		};
	});

/**
 * One runtime root at one store version, or the version alone when the root is gone or nothing it
 * shows can have changed since `after`.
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
				if (
					after !== undefined &&
					!(yield* changedSince(after, [...sessions, ...links.values()]))
				)
					return { version };
				const root: RootFacts = {
					...(yield* loadFacts(rootId, links)),
					rootId,
					version,
					children: sessions.filter(({ id }) => id !== rootId),
				};
				return { version, root };
			}),
		);
	});
