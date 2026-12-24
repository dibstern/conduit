import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { SqliteClient } from "@effect/sql-sqlite-node";
import Database from "better-sqlite3";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import {
	effectMigrationEntries,
	makeEffectSqlMigrator,
} from "../../../src/lib/persistence/effect/migrations.js";
import { COMMAND_RECEIPTS_AS_READ } from "../../../src/lib/provider/orchestration-read-model.js";
import { sendToken } from "../../../src/lib/provider/runner/runner-protocol.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const tables = [
	"command_receipts",
	"events",
	"provider_command_interactions",
	"provider_command_meta",
	"provider_command_outbox",
	"provider_command_sessions",
	"provider_command_tombstones",
	"provider_command_turns",
] as const;

function provenance(fixture: ProcessHarness, slug: string) {
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		return {
			events: db
				.prepare(`SELECT type, project_id, COUNT(*) AS count
				FROM events WHERE project_id = ? GROUP BY type, project_id ORDER BY type, project_id`)
				.all(slug),
			receipts: db
				.prepare(`SELECT command_type, status, project_key, COUNT(*) AS count
				FROM ${COMMAND_RECEIPTS_AS_READ} receipt WHERE project_key = ? GROUP BY command_type, status, project_key
				ORDER BY command_type, status, project_key`)
				.all(slug),
			tables: tables.map((table) => ({
				table,
				column: table === "events" ? "project_id" : "project_key",
				rows: db
					.prepare(`SELECT ${table === "events" ? "project_id" : "project_key"} AS project, COUNT(*) AS count FROM ${table}
					WHERE ${table === "events" ? "project_id" : "project_key"} = ? GROUP BY project ORDER BY project`)
					.all(slug) as Array<{
					project: string | null;
					count: number;
				}>,
			})),
		};
	} finally {
		db.close();
	}
}

function outbox(fixture: ProcessHarness, slug: string) {
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		return db
			.prepare(`SELECT command_id, effect_type, status, attempt_count,
				(SELECT json_extract(data, '$.transmission') FROM events WHERE type = 'run.dispatched'
					AND json_extract(data, '$.commandId') = command.command_id) AS dispatched,
				(SELECT COUNT(*) FROM events WHERE type = 'run.dispatched'
					AND json_extract(data, '$.commandId') = command.command_id) AS dispatches
			FROM provider_command_outbox command WHERE project_key = ? ORDER BY request_sequence`)
			.all(slug) as Array<{
			command_id: string;
			effect_type: string;
			status: string;
			attempt_count: number;
			dispatched: number | null;
			dispatches: number;
		}>;
	} finally {
		db.close();
	}
}

// Copy daemon-written history into the actual schema immediately before this
// ticket. No DROP COLUMN simulation: the old migration registry creates it.
async function stagePreProvenanceStore(
	filename: string,
	daemonFilename: string,
	slug: string,
) {
	copyFileSync(daemonFilename, filename);
	const scoped = new Database(filename);
	try {
		scoped.pragma("foreign_keys = OFF");
		const names = scoped
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
			)
			.all() as Array<{ name: string }>;
		for (const { name } of names) {
			const columns = scoped.pragma(`table_info(${name})`) as Array<{
				name: string;
			}>;
			const owner = columns.find(
				({ name }) => name === "project_id" || name === "project_key",
			);
			if (owner)
				scoped
					.prepare(`DELETE FROM ${name} WHERE ${owner.name} IS NOT ?`)
					.run(slug);
		}
		for (const { name } of names) {
			const columns = scoped.pragma(`table_info(${name})`) as Array<{
				name: string;
			}>;
			if (columns.some(({ name }) => name === "session_id"))
				scoped.exec(
					`DELETE FROM ${name} WHERE session_id NOT IN (SELECT id FROM sessions)`,
				);
		}
		scoped.exec(
			"DELETE FROM message_parts WHERE message_id NOT IN (SELECT id FROM messages)",
		);
	} finally {
		scoped.close();
	}
	const source = `${filename}.before-provenance`;
	copyFileSync(filename, source);
	for (const suffix of ["", "-wal", "-shm"])
		rmSync(`${filename}${suffix}`, { force: true });
	await Effect.runPromise(
		Effect.scoped(
			makeEffectSqlMigrator(
				Object.fromEntries(Object.entries(effectMigrationEntries).slice(0, 44)),
			).pipe(Effect.provide(SqliteClient.layer({ filename }))),
		),
	);
	const db = new Database(filename);
	try {
		db.pragma("foreign_keys = OFF");
		db.prepare("ATTACH DATABASE ? AS previous").run(source);
		const names = db
			.prepare(`SELECT name FROM sqlite_master
			WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
			AND name != 'effect_sql_migrations'
			AND name IN (SELECT name FROM previous.sqlite_master WHERE type = 'table')
			ORDER BY name`)
			.all() as Array<{ name: string }>;
		// The retired activities projection no longer exists in the current store.
		db.transaction(() => {
			for (const { name } of names) {
				// The current store may have dropped a column the old schema had.
				const columns = (
					db
						.prepare(
							"SELECT name FROM pragma_table_info(?, 'main') WHERE name IN (SELECT name FROM pragma_table_xinfo(?, 'previous'))",
						)
						.all(name, name) as Array<{ name: string }>
				)
					.map((column) => `"${column.name}"`)
					.join(", ");
				db.exec(`DELETE FROM ${name}`);
				db.exec(
					`INSERT INTO ${name} (${columns}) SELECT ${columns} FROM previous.${name}`,
				);
			}
		})();
		expect(db.pragma("table_info(events)")).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ name: "project_id" })]),
		);
		// Exercise real legacy folder keys, including metadata PK collisions.
		for (const table of tables.filter((table) => table !== "events"))
			db.exec(`UPDATE ${table} SET project_key = 'legacy-folder'`);
		db.exec(`INSERT INTO provider_command_meta
			(project_key, last_applied_sequence, schema_version, rebuilt_at)
			SELECT 'other-legacy-folder', last_applied_sequence + 1, schema_version, rebuilt_at
			FROM provider_command_meta`);
	} finally {
		db.close();
	}
}

describe("Project provenance through the built daemon", () => {
	let harness: ProcessHarness | undefined;
	let scenario = "setup";
	let evidence: Record<string, unknown> = {};
	const slugs = ["process-test", "provenance-two"];

	afterEach(async ({ task }) => {
		if (!harness) return;
		const fixture = harness;
		try {
			evidence["process"] = fixture.proof();
			const runnerLog = join(fixture.configDir, "runners.log");
			evidence["runnerLogTail"] = existsSync(runnerLog)
				? readFileSync(runnerLog).subarray(-8_000).toString()
				: "";
			evidence["errors"] =
				task.result?.errors?.map(({ message }) => message) ?? [];
			await fixture.dispose();
			expect(fixture.remainingRunnerPids()).toEqual([]);
		} finally {
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				`test-results/82tn-2-${scenario}.json`,
				JSON.stringify(evidence, null, 2).replaceAll(fixture.root, "<root>"),
			);
			harness = undefined;
			vi.unstubAllEnvs();
		}
	});

	async function start(name: string) {
		scenario = name;
		evidence = {};
		for (const key of [
			"GIT_DIR",
			"GIT_INDEX_FILE",
			"GIT_WORK_TREE",
			"GIT_COMMON_DIR",
		])
			vi.stubEnv(key, undefined);
		harness = await ProcessHarness.start();
		const second = join(harness.root, "provenance-two");
		mkdirSync(second);
		await sendRpcRequest(join(harness.configDir, "relay.sock"), {
			_tag: "SaveProject",
			folders: [second],
		});
		return harness;
	}

	it("creates, sends, approves and deletes in two projects, executing each command once", async () => {
		const fixture = await start("commands");
		const projects = [];
		for (const slug of slugs) {
			const browser = await fixture.connect(
				undefined,
				`provenance-${slug}`,
				slug,
			);
			const sessionId = await browser.createSession("Project provenance");
			await browser.send(sessionId, "stream-parity");
			await vi.waitFor(() =>
				expect(outbox(fixture, slug)).toMatchObject([
					{ status: "completed", attempt_count: 1 },
				]),
			);
			const commandId = outbox(fixture, slug)[0]?.command_id;
			expect(commandId).toBeDefined();
			// Replay the identical command through RPC. Its durable receipt must
			// suppress a second provider execution, including after the next turn.
			const replay = () =>
				sendRpcRequest(join(fixture.configDir, "relay.sock"), {
					_tag: "input.submit",
					sessionId,
					originId: `provenance-${slug}`,
					inputId: commandId ?? "missing-command",
					delivery: "queue",
					text: "stream-parity",
				});
			await replay();
			const cursor = browser.frames.length;
			const approvalsBefore = fixture.marks.filter(
				(mark) =>
					mark.kind === "runner-command" && mark.type === "resolve-permission",
			).length;
			const pending = browser.send(sessionId, "approval-parity");
			const request = await browser.waitFor(
				(message) => message["type"] === "permission_pending",
				cursor,
			);
			await browser.answerApproval(request, "allow");
			await pending;
			await replay();
			await vi.waitFor(() =>
				expect(outbox(fixture, slug)).toMatchObject([
					{ status: "completed", attempt_count: 1 },
					{ status: "completed", attempt_count: 1 },
					{ status: "completed", attempt_count: 1 },
				]),
			);
			const manifest = provenance(fixture, slug);
			expect(manifest.events).toEqual(
				expect.arrayContaining([
					{ type: "session.created", project_id: slug, count: 1 },
					{ type: "permission.asked", project_id: slug, count: 1 },
					{ type: "permission.resolved", project_id: slug, count: 1 },
					{ type: "input.admitted", project_id: slug, count: 2 },
					{ type: "input.sent", project_id: slug, count: 2 },
				]),
			);
			// A held send reaches the runner named by its Send Token alone, minted from
			// its hold's run.dispatched (CONTRACT.md 3055-3060); deletion drops the events.
			const sends = outbox(fixture, slug);
			expect(sends.map(({ dispatches }) => dispatches)).toEqual([1, 1, 0]);
			const runnerIds = new Map(
				sends.map((command) => [
					command.command_id,
					command.dispatched === null
						? command.command_id
						: sendToken("hold", command.command_id, command.dispatched),
				]),
			);
			await browser.deleteSession(sessionId);
			// Ending the session on delete is an outbox command too.
			await vi.waitFor(() => {
				const commands = outbox(fixture, slug);
				expect(commands).toHaveLength(4);
				expect(commands.every(({ status }) => status === "completed")).toBe(
					true,
				);
			});
			await vi.waitFor(() =>
				expect(provenance(fixture, slug).events).toEqual([
					{ type: "session.deleted", project_id: slug, count: 1 },
				]),
			);
			const afterDeletion = provenance(fixture, slug);
			for (const snapshot of [manifest, afterDeletion])
				for (const table of snapshot.tables)
					for (const row of table.rows)
						expect(row.project, table.table).toBe(slug);
			// End stops its runner through requestStop and a reconciler shutdown
			// (C 6.3), not a runner command; its completed row proves delivery.
			for (const command of outbox(fixture, slug)) {
				expect(
					fixture.marks.filter(
						(mark) =>
							mark.kind === "runner-command" &&
							mark.commandId ===
								(runnerIds.get(command.command_id) ?? command.command_id),
					),
				).toHaveLength(command.effect_type === "end_session" ? 0 : 1);
			}
			const approvalExecutions =
				fixture.marks.filter(
					(mark) =>
						mark.kind === "runner-command" &&
						mark.type === "resolve-permission",
				).length - approvalsBefore;
			expect(approvalExecutions).toBe(1);
			projects.push({
				projectId: slug,
				...manifest,
				afterDeletion,
				executions: {
					send: 2,
					approve: approvalExecutions,
					create: 1,
					delete: 1,
				},
			});
		}
		expect(
			fixture.marks.filter(
				(mark) =>
					mark.kind === "runner-command" && mark.type === "resolve-permission",
			),
		).toHaveLength(2);
		evidence["projects"] = projects.sort((a, b) =>
			a.projectId.localeCompare(b.projectId),
		);
	}, 90_000);

	it("stamps pre-migration stores on open and preserves session lists, transcripts and event ordering", async () => {
		const fixture = await start("stamping");
		const histories = [];
		for (const slug of slugs) {
			const browser = await fixture.connect(undefined, undefined, slug);
			const sessionId = await browser.createSession(`History ${slug}`);
			await browser.send(sessionId, "stream-parity");
			await vi.waitFor(() =>
				expect(outbox(fixture, slug)[0]?.status).toBe("completed"),
			);
			const { sessions } = await sendRpcRequest(
				join(fixture.configDir, "relay.sock"),
				{ _tag: "ListDaemonSessions", projectSlug: slug, scope: slug },
			);
			histories.push({
				slug,
				sessionId,
				// Schema 44 predates a session's stored launch.
				sessions: sessions.map(({ launch: _launch, ...session }) => session),
				// Schema 44 predates per-turn effort/context storage (30340031).
				history: (await browser.history(sessionId)).map((message) => {
					if (!message.modelExecution) return message;
					const {
						contextWindow: _contextWindow,
						effort: _effort,
						...modelExecution
					} = message.modelExecution;
					return { ...message, modelExecution };
				}),
			});
		}
		await fixture.terminate();
		for (const slug of slugs) {
			const legacy = fixture.legacyProjectStorePath(slug);
			mkdirSync(dirname(legacy), { recursive: true });
			await stagePreProvenanceStore(legacy, fixture.daemonStorePath(), slug);
		}
		for (const suffix of ["", "-wal", "-shm"])
			rmSync(`${fixture.daemonStorePath()}${suffix}`, { force: true });
		await fixture.restart();
		const projects = [];
		for (const before of histories) {
			const browser = await fixture.connect(
				before.sessionId,
				undefined,
				before.slug,
			);
			expect(await browser.history(before.sessionId)).toEqual(before.history);
			const { sessions } = await sendRpcRequest(
				join(fixture.configDir, "relay.sock"),
				{
					_tag: "ListDaemonSessions",
					projectSlug: before.slug,
					scope: before.slug,
				},
			);
			expect(sessions).toEqual(before.sessions);
			const manifest = provenance(fixture, before.slug);
			for (const table of manifest.tables)
				for (const row of table.rows)
					expect(row.project, table.table).toBe(before.slug);
			const db = new Database(fixture.daemonStorePath(), {
				readonly: true,
			});
			const old = new Database(
				`${fixture.legacyProjectStorePath(before.slug)}.before-provenance`,
				{ readonly: true },
			);
			try {
				const columns =
					"event_id, session_id, stream_version, type, data, metadata, provider, created_at";
				const stamped = old
					.prepare(`SELECT ${columns} FROM events ORDER BY sequence`)
					.all();
				// CONTRACT.md 224 (row 215): startup retires the send's surviving runner before it
				// serves, and the write that retires it appends one process_lost after the history.
				const events = db
					.prepare<[string], { type: string; session_id: string }>(
						`SELECT ${columns} FROM events WHERE project_id = ? ORDER BY sequence`,
					)
					.all(before.slug);
				expect(events.slice(0, stamped.length)).toEqual(stamped);
				expect(
					events
						.slice(stamped.length)
						.map(({ type, session_id }) => ({ type, session_id })),
				).toEqual([
					{ type: "evidence.process_lost", session_id: before.sessionId },
				]);
			} finally {
				db.close();
				old.close();
			}
			projects.push({
				projectId: before.slug,
				...manifest,
				stamping: {
					sessionsUnchanged: true,
					transcriptsUnchanged: true,
					eventsUnchanged: true,
				},
			});
		}
		await fixture.terminate();
		await fixture.restart();
		for (const project of projects)
			expect(provenance(fixture, project.projectId)).toEqual({
				events: project.events,
				receipts: project.receipts,
				tables: project.tables,
			});
		evidence["projects"] = projects.sort((a, b) =>
			a.projectId.localeCompare(b.projectId),
		);
	}, 90_000);
});
