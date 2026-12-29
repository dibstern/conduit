import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Option, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { AccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import { listDaemonSessions } from "../../../src/lib/domain/daemon/Services/daemon-session-reader.js";
import { makeProjectRegistryLive } from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import {
	makeSessionActivity,
	SessionActivityTag,
} from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { makeSessionRows } from "../../../src/lib/domain/daemon/Services/session-rows.js";
import type { Envelope } from "../../../src/lib/domain/project-services/Services/read-model-subscription.js";
import { ConfigTag } from "../../../src/lib/domain/project-services/Services/services.js";
import { SessionEventBusLive } from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { subscribeSessionFamily } from "../../../src/lib/domain/project-services/Services/session-family-subscription.js";
import { makeSessionListOperations } from "../../../src/lib/domain/project-services/Services/session-manager-list.js";
import { subscribeShell } from "../../../src/lib/domain/project-services/Services/shell-subscription.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	makePersistenceEffectLayer,
	PersistenceStore,
	type PersistenceStoreContext,
} from "../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { ledgerTasksWakes } from "../../../src/lib/persistence/effect/run-ledger-arm.js";
import {
	type CanonicalEvent,
	canonicalEvent,
	type EventPayloadMap,
} from "../../../src/lib/persistence/events.js";
import type { SessionInfo } from "../../../src/lib/shared-types.js";
import { publishLedgerTasks, publishRun } from "../../helpers/ledger-tasks.js";
import {
	makeMockAccountDirectory,
	makeMockConfig,
} from "../../helpers/mock-factories.js";

const sessionId = "same-session";

const rowFields = (row: SessionInfo | undefined) => {
	if (!row) throw new Error("Expected the seeded session row");
	return {
		attention: row.attention,
		backgroundWork: row.backgroundWork,
		compacting: row.compacting,
		retrying: row.retrying,
		workspaceHint: row.workspaceHint,
		status: row.status,
	};
};

const claude = (metadata = {}) => ({ provider: "claude", metadata });

/** A store whose Task Runs reach the session rows, as a daemon wires them. */
const rowsOfTasks = Effect.gen(function* () {
	const activity = yield* SessionActivityTag;
	ledgerTasksWakes.set(
		yield* SqlClient.SqlClient,
		new Set([
			(id, tasks, ledger) =>
				void activity.background.publish(id, tasks, ledger),
		]),
	);
	return {
		commit: yield* makeCommitAndSignal,
		rows: yield* makeSessionRows({ slug: "project", folders: ["/tmp"] }),
	};
});
const rowsOfTasksLayer = Layer.mergeAll(
	makePersistenceEffectLayer(
		":memory:",
		"project",
		undefined,
		SessionEventBusLive,
	),
	Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
	Layer.effect(SessionActivityTag, makeSessionActivity),
);

const snapshotRow = (snapshot: Option.Option<Envelope<SessionInfo>>) => {
	if (Option.isNone(snapshot) || snapshot.value._tag !== "snapshot")
		throw new Error("Expected a subscription snapshot");
	return snapshot.value.rows.find((row) => row.id === sessionId);
};

describe("Session Rows read paths", () => {
	for (const scope of ["project", "projects"] as const) {
		it.effect(
			`keeps the companion count and ${scope} page consistent across a queued write`,
			() =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const readQuery = yield* ReadQueryEffectTag;
					yield* sql`INSERT INTO sessions (id, project_id, provider, title, settled_at, created_at, updated_at)
						VALUES ('settled', 'project', 'opencode', 'Settled', 100, 1, 1)`;
					const project = { slug: "project", folders: ["/tmp"] as const };
					const rows = yield* makeSessionRows(
						scope === "project" ? project : { projects: () => [project] },
					);
					const counted = yield* Deferred.make<void>();
					const writing = yield* Deferred.make<void>();
					// Fork outside the listing so the writer cannot inherit its transaction.
					const writer = yield* Effect.forkChild(
						Effect.gen(function* () {
							yield* Deferred.await(counted);
							yield* Deferred.succeed(writing, undefined);
							yield* sql`UPDATE sessions SET settled_at = NULL WHERE id = 'settled'`;
						}),
					);
					const result = yield* rows.listWith(
						undefined,
						readQuery.countSettledSessions({ projectIds: ["project"] }).pipe(
							Effect.tap(() =>
								Effect.gen(function* () {
									yield* Deferred.succeed(counted, undefined);
									yield* Deferred.await(writing);
									yield* Effect.yieldNow;
								}),
							),
						),
					);
					expect(result.companion).toBe(1);
					expect(result.sessions).toMatchObject([
						{ id: "settled", projectSlug: "project", settledAt: 100 },
					]);
					yield* Fiber.join(writer);
					expect(
						yield* readQuery.countSettledSessions({ projectIds: ["project"] }),
					).toBe(0);
				}).pipe(
					Effect.provide(
						Layer.mergeAll(
							makePersistenceEffectLayer(":memory:", "project"),
							Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
							Layer.effect(SessionActivityTag, makeSessionActivity),
						),
					),
				),
		);
	}

	it.effect(
		"a row's task takes its command and Child Session from their owners; learning or losing one after it started sends the row (hyx7k.5)",
		() =>
			Effect.gen(function* () {
				const { commit, rows } = yield* rowsOfTasks;
				const key = { taskId: "a", runId: "r-a" };
				let seen = 0;
				/** The tasks of the root's row, when it changed since the last look. */
				const sent = Effect.suspend(() => rows.read({ after: seen })).pipe(
					Effect.map((list) => {
						seen = list.version;
						return list.rows.find(({ item }) => item.id === sessionId)?.item
							.backgroundTasks;
					}),
				);
				yield* commit([
					canonicalEvent(
						"session.created",
						sessionId,
						{ sessionId, title: "Root", provider: "claude" },
						claude(),
					),
					canonicalEvent(
						"session.created",
						"child",
						{
							sessionId: "child",
							title: "Child",
							provider: "claude",
							parentId: sessionId,
						},
						claude(),
					),
					canonicalEvent(
						"evidence.process_started",
						sessionId,
						{ runnerId: "rn", label: "rn:1", reattached: false },
						claude(),
					),
					canonicalEvent(
						"evidence.task_event",
						sessionId,
						{
							label: "rn:1",
							key,
							event: {
								tag: "started",
								taskType: "local_agent",
								description: "Look around",
								backgrounded: true,
								ambient: false,
								toolCallId: "call-a",
							},
						},
						claude(),
					),
				]);
				const started = yield* sent;
				expect(started).toMatchObject([{ id: "a" }]);
				expect(started?.[0]).not.toHaveProperty("detail");
				expect(yield* sent).toBeUndefined();
				yield* commit([
					canonicalEvent(
						"tool.started",
						sessionId,
						{
							messageId: "m",
							partId: "p",
							toolName: "Task",
							callId: "call-a",
							input: {
								tool: "Task",
								description: "Look",
								prompt: "Look",
								subagentType: "Explore",
							},
						},
						claude(),
					),
				]);
				expect(yield* sent).toMatchObject([{ id: "a", detail: "Explore" }]);
				yield* commit([
					canonicalEvent(
						"run.started",
						"child",
						{ inputId: "in-c", requestedRunId: "run-c", taskRun: key },
						claude({ runId: "run-c" }),
					),
				]);
				expect(yield* sent).toMatchObject([
					{ id: "a", detail: "Explore", childSessionId: "child" },
				]);
				yield* commit([
					canonicalEvent(
						"tool.running",
						sessionId,
						{ messageId: "m", partId: "p", metadata: { toolUses: 3 } },
						claude(),
					),
				]);
				expect(yield* sent).toBeUndefined();
				yield* commit([
					canonicalEvent(
						"tool.running",
						sessionId,
						{
							messageId: "m",
							partId: "p",
							metadata: { workflowName: "Audit" },
						},
						claude(),
					),
				]);
				expect(yield* sent).toMatchObject([{ id: "a", detail: "Audit" }]);
				yield* commit([
					canonicalEvent(
						"message.part.removed",
						sessionId,
						{ messageId: "m", partId: "p" },
						claude(),
					),
				]);
				const lost = yield* sent;
				expect(lost).toMatchObject([{ id: "a", childSessionId: "child" }]);
				expect(lost?.[0]).not.toHaveProperty("detail");
			}).pipe(Effect.provide(rowsOfTasksLayer)),
	);

	it.effect(
		"after each commit the rows sent show an open run what a fresh list does, whichever session joins or leaves its family late (hyx7k.5)",
		() =>
			Effect.gen(function* () {
				const { commit, rows } = yield* rowsOfTasks;
				const session = (id: string, more = {}) =>
					canonicalEvent(
						"session.created",
						id,
						{ sessionId: id, title: id, provider: "claude", ...more },
						claude(),
					);
				const a = { taskId: "a", runId: "r-a" };
				const task = (
					key: { taskId: string; runId: string },
					event: EventPayloadMap["evidence.task_event"]["event"],
				) =>
					canonicalEvent(
						"evidence.task_event",
						sessionId,
						{ label: "rn:1", key, event },
						claude(),
					);
				const start = (key: { taskId: string; runId: string }) =>
					task(key, {
						tag: "started",
						taskType: "local_bash",
						description: key.taskId,
						backgrounded: true,
						ambient: false,
						toolCallId: `call-${key.taskId}`,
					});
				let seen = 0;
				let held: unknown;
				/** Commits, and reads the root's row the way a browser that stays is sent it. */
				const shows = (step: string, ...events: CanonicalEvent[]) =>
					Effect.gen(function* () {
						yield* commit(events);
						const sent = yield* rows.read({ after: seen });
						seen = sent.version;
						const row = sent.rows.find(({ item }) => item.id === sessionId);
						if (row) held = row.item.backgroundTasks;
						const fresh = (yield* rows.read({ after: 0 })).rows.find(
							({ item }) => item.id === sessionId,
						)?.item.backgroundTasks;
						expect(held, step).toEqual(fresh);
						return fresh?.find(({ id }) => id === "n");
					});
				yield* shows(
					"n starts",
					session(sessionId),
					session("child"),
					canonicalEvent(
						"evidence.process_started",
						sessionId,
						{ runnerId: "rn", label: "rn:1", reattached: false },
						claude(),
					),
					start(a),
					task(a, { tag: "ended", outcome: "completed" }),
					canonicalEvent(
						"tool.started",
						"child",
						{
							messageId: "m",
							partId: "p",
							toolName: "Bash",
							callId: "call-n",
							input: { tool: "Bash", command: "pnpm dev" },
						},
						claude(),
					),
					start({ taskId: "n", runId: "r-n" }),
				);
				expect(
					yield* shows(
						"its session joins",
						session("child", { parentId: sessionId }),
					),
				).toMatchObject({ detail: "pnpm dev" });
				expect(
					yield* shows(
						"its session is the ended a",
						canonicalEvent(
							"run.started",
							"child",
							{ inputId: "in-c", requestedRunId: "run-c", taskRun: a },
							claude({ runId: "run-c" }),
						),
					),
				).toMatchObject({ parentTaskId: "a" });
				expect(
					yield* shows(
						"its session is deleted",
						canonicalEvent(
							"session.deleted",
							"child",
							{ sessionId: "child" },
							claude(),
						),
					),
				).not.toHaveProperty("detail");
			}).pipe(Effect.provide(rowsOfTasksLayer)),
	);

	for (const provider of ["claude", "cursor", "opencode"]) {
		it.effect(
			`Stop availability follows durable membership and delivery on ${provider}`,
			() =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const commit = yield* makeCommitAndSignal;
					const rows = yield* makeSessionRows({
						slug: "project",
						folders: ["/tmp"],
					});
					yield* commit([
						canonicalEvent("session.created", sessionId, {
							sessionId,
							title: "After reply",
							provider,
						}),
						canonicalEvent(
							"run.requested",
							sessionId,
							{ runId: "reply", inputId: "a" },
							{ provider, metadata: { runId: "reply" } },
						),
						canonicalEvent(
							"message.created",
							sessionId,
							{ sessionId, messageId: "a", inputId: "a", role: "user" },
							{ provider, metadata: { runId: "reply" } },
						),
						canonicalEvent(
							"run.started",
							sessionId,
							{ inputId: "a", requestedRunId: "reply" },
							{ provider, metadata: { runId: "reply" } },
						),
						canonicalEvent(
							"turn.completed",
							sessionId,
							{ messageId: "assistant-a" },
							{ provider: "claude", metadata: { runId: "reply" } },
						),
						canonicalEvent("input.admitted", sessionId, {
							sessionId,
							inputId: "b",
							delivery: "steer",
							request: { text: "correction" },
						}),
						canonicalEvent("input.sent", sessionId, {
							sessionId,
							inputId: "b",
							steer: true,
						}),
						canonicalEvent(
							"run.requested",
							sessionId,
							{ runId: "steer", inputId: "b" },
							{ provider, metadata: { runId: "steer" } },
						),
					]);
					yield* sql`INSERT INTO provider_command_outbox (request_sequence, command_id, project_key, session_id, provider_id, effect_type, run_id, payload_json, recorded_status, attempt_count, requested_at, updated_at)
					VALUES (1, 'b', 'project', ${sessionId}, ${provider}, 'send_turn', 'steer', '{}', 'running', 1, 1, 1)`;
					// 82tn.32.30: busy, and so Stop, follow the view's active Run; these facts skip the arm.
					publishRun((yield* SessionActivityTag).background, sessionId);
					const visible = Effect.map(rows.list(), (items) =>
						items.find(({ id }) => id === sessionId),
					);
					expect(yield* visible).toMatchObject({
						status: "busy",
						canStop: provider !== "claude",
					});
					yield* sql`UPDATE provider_command_outbox SET error_code = 'delivery_indeterminate' WHERE command_id = 'b'`;
					expect(yield* visible).toMatchObject({
						status: "busy",
						canStop: true,
					});
					yield* sql`UPDATE provider_command_outbox SET error_code = NULL WHERE command_id = 'b'`;
					// Placement makes a pending reservation stoppable even before acceptance.
					yield* commit([
						canonicalEvent(
							"message.created",
							sessionId,
							{
								sessionId,
								messageId: "b",
								inputId: "b",
								role: "user",
							},
							{ provider, metadata: { runId: "steer" } },
						),
					]);
					expect(yield* visible).toMatchObject({
						status: "busy",
						canStop: true,
					});
					expect(
						yield* sql`SELECT status, started_at FROM provider_runs WHERE id = 'steer'`,
					).toEqual([{ status: "pending", started_at: null }]);
					yield* commit([
						canonicalEvent(
							"run.started",
							sessionId,
							{ inputId: "b", requestedRunId: "steer" },
							{ provider, metadata: { runId: "steer" } },
						),
					]);
					expect(yield* visible).toMatchObject({
						status: "busy",
						canStop: true,
					});
				}).pipe(
					Effect.provide(
						Layer.mergeAll(
							makePersistenceEffectLayer(":memory:", "project"),
							Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
							Layer.effect(SessionActivityTag, makeSessionActivity),
						),
					),
				),
		);
	}

	for (const [taskType, attention] of [
		// 8.2 (CONTRACT.md 2778-2781): monitor tasks monitor; a shell is work.
		["monitor", "monitoring"],
		["local_bash", "working"],
	] as const) {
		it.effect(
			`shares ${attention} activity and hint dismissals across all four readers`,
			() => {
				const configDir = mkdtempSync(join(tmpdir(), "conduit-session-rows-"));
				const projectDir = join(configDir, "project-folder");
				const slug = "project";
				const folders: [string] = [projectDir];
				mkdirSync(projectDir);
				return Effect.gen(function* () {
					yield* Effect.addFinalizer(() =>
						Effect.sync(() =>
							rmSync(configDir, { recursive: true, force: true }),
						),
					);
					const activity = yield* makeSessionActivity;
					const activityLayer = Layer.succeed(SessionActivityTag)(activity);
					const persistence = makePersistenceEffectLayer(
						join(configDir, "events.db"),
						slug,
						undefined,
						SessionEventBusLive,
					).pipe(Layer.provide(activityLayer));
					const store = Layer.effect(
						PersistenceStore,
						Effect.context<PersistenceStoreContext>(),
					).pipe(Layer.provideMerge(persistence));
					const layer = Layer.mergeAll(
						store,
						activityLayer,
						SessionEventBusLive,
						Layer.succeed(ConfigTag)(
							makeMockConfig({ configDir, projectDir, slug }),
						),
						Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
						makeProjectRegistryLive([{ slug, title: "Project", folders }]),
					);
					yield* Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						const readQuery = yield* ReadQueryEffectTag;
						const accounts = yield* AccountDirectory;
						const runner = yield* ProjectionRunnerEffectTag;
						yield* runner.recover();
						const commit = yield* makeCommitAndSignal;
						yield* commit([
							canonicalEvent("session.created", sessionId, {
								sessionId,
								title: "Shared row",
								provider: "claude",
							}),
							canonicalEvent("session.workspace_hint_changed", sessionId, {
								path: "/workspace/hint",
							}),
						]);
						publishLedgerTasks(activity.background, {
							sessionId,
							kind: "snapshot",
							tasks: [
								{ id: "task", type: taskType, description: "Background work" },
							],
						});
						activity.compactions.observe([
							canonicalEvent("session.compaction", sessionId, {
								sessionId,
								state: "started",
								detail: "Compacting context",
							}),
						]);
						activity.retries.observe([
							canonicalEvent("session.status", sessionId, {
								sessionId,
								status: "retry",
								message: "Retrying request",
							}),
						]);
						yield* commit.write((_project, _stamp, overlay) =>
							overlay([sessionId]),
						);
						const operations = makeSessionListOperations({
							readQuery,
							sql,
							accounts,
							activity,
							projectFolders: folders,
							projectSlug: slug,
						});
						const readAll = Effect.gen(function* () {
							const daemonProject = yield* operations.serviceListSessions();
							const shell = yield* Stream.runHead(
								subscribeShell().pipe(
									Stream.filter((frame) => frame._tag !== "projects"),
								),
							);
							const family = yield* Stream.runHead(
								subscribeSessionFamily({ sessionId }),
							);
							const daemon = yield* listDaemonSessions();
							expect(daemon.availability).toEqual([
								{ projectSlug: slug, available: true },
							]);
							return [
								daemonProject.find((row) => row.id === sessionId),
								snapshotRow(shell),
								snapshotRow(family),
								daemon.sessions.find((row) => row.id === sessionId),
							];
						});
						const visible = yield* readAll;
						for (const row of visible)
							expect(rowFields(row)).toEqual({
								attention,
								backgroundWork: attention,
								compacting: "Compacting context",
								retrying: "Retrying request",
								workspaceHint: "/workspace/hint",
								status: "idle",
							});
						const [stored] = yield* sql<{ workspace_hint_sequence: number }>`
						SELECT workspace_hint_sequence FROM sessions WHERE id = ${sessionId}`;
						if (!stored) throw new Error("Expected the stored hint generation");
						activity.hintDismissals.set(
							sessionId,
							stored.workspace_hint_sequence,
						);
						for (const row of yield* readAll) {
							expect(rowFields(row)).toEqual({
								...rowFields(visible[0]),
								workspaceHint: undefined,
							});
						}
					}).pipe(Effect.provide(layer, { local: true }));
				});
			},
		);
	}
});
