import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteClient as EffectSqliteClient } from "@effect/sql-sqlite-node";
import { describe, it } from "@effect/vitest";
import Database from "better-sqlite3";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { PersistenceProjectTag } from "../../../src/lib/domain/persistence/Services/persistence-service.js";
import {
	PendingInteractionServiceLive,
	PendingInteractionServiceTag,
} from "../../../src/lib/domain/project-services/Services/pending-interaction-service.js";
import { restoreClaudeQuestionsFromStore } from "../../../src/lib/domain/project-services/Services/restore-claude-questions.js";
import { strandedChildren } from "../../../src/lib/domain/project-services/Services/session-status-poller.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	EventStoreEffectTag,
	makeEventStoreEffect,
} from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { makeEffectSqlMigrator } from "../../../src/lib/persistence/effect/migrations.js";
import {
	deriveSessionSnooze,
	makeReadQueryEffect,
	ReadQueryEffectTag,
	sessionRowsToSessionInfoList,
} from "../../../src/lib/persistence/effect/read-query-effect.js";
import {
	refreshSidebar,
	rerootSession,
} from "../../../src/lib/persistence/effect/sidebar-projection.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import type { SessionRow } from "../../../src/lib/persistence/read-model-types.js";
import { sessionFamilyWindowQuery } from "../../../src/lib/persistence/session-family-query.js";
import { messageRowsToHistory } from "../../../src/lib/persistence/session-history-adapter.js";
import { pendingClaudeQuestionToolsQuery } from "../../../src/lib/persistence/startup-restore-queries.js";
import {
	type AutoArchiveFacts,
	shouldArchiveIdleSession,
} from "../../../src/lib/session/auto-archive-policy.js";
import { readPersistedAutoArchiveFacts } from "../../../src/lib/session/auto-archive-sweep.js";
import { activityFrom } from "../../helpers/ledger-tasks.js";

const scope = { projectIds: ["test-project"] } as const;

const testLayer = EffectSqliteClient.layer({ filename: ":memory:" });

it.effect(
	"shows a pending run reservation as busy without inventing intake",
	() =>
		Effect.gen(function* () {
			const commit = yield* makeCommitAndSignal;
			const read = yield* ReadQueryEffectTag;
			const sql = yield* SqlClient.SqlClient;
			yield* commit([
				canonicalEvent("session.created", "reserved", {
					sessionId: "reserved",
					provider: "claude",
					title: "Preparing the first input",
				}),
				canonicalEvent(
					"run.requested",
					"reserved",
					{ runId: "reservation", inputId: "input" },
					{ metadata: { runId: "reservation" } },
				),
			]);
			// The row's status; the list reads working from the activity view (82tn.32.30).
			expect(yield* read.getSessionStatus("reserved")).toBe("busy");
			expect(yield* sql`SELECT status, started_at FROM provider_runs`).toEqual([
				{ status: "pending", started_at: null },
			]);
			yield* commit([
				canonicalEvent(
					"message.created",
					"reserved",
					{ sessionId: "reserved", messageId: "input", role: "user" },
					{ metadata: { runId: "reservation" } },
				),
			]);
			expect(yield* sql`SELECT state, started_at FROM turns`).toEqual([
				{ state: "pending", started_at: null },
			]);
			expect(
				yield* sql`SELECT type FROM events WHERE type = 'run.started'`,
			).toEqual([]);
			yield* commit([
				canonicalEvent(
					"turn.error",
					"reserved",
					{ messageId: "", error: "Preparation failed" },
					{ provider: "claude", metadata: { runId: "reservation" } },
				),
			]);
			for (const rows of [
				yield* read.listSessionInfos(scope),
				(yield* read.readSessionList(scope)).rows.map(({ item }) => item),
			]) {
				const row = rows.find(({ id }) => id === "reserved");
				expect(row).toMatchObject({ status: "idle", attention: "error" });
				expect(row).not.toHaveProperty("processing");
			}
			yield* commit([
				canonicalEvent(
					"run.requested",
					"reserved",
					{ runId: "reservation", inputId: "input" },
					{ metadata: { runId: "reservation" } },
				),
			]);
			expect(yield* read.getSessionStatus("reserved")).toBe("idle");
			expect(yield* sql`SELECT status, started_at FROM provider_runs`).toEqual([
				{ status: "error", started_at: null },
			]);
			yield* commit([
				canonicalEvent("run.requested", "reserved", {
					runId: "fresh",
					inputId: "fresh-input",
				}),
			]);
			expect(yield* read.getSessionStatus("reserved")).toBe("busy");
			yield* commit([
				canonicalEvent("run.requested", "reserved", {
					runId: "waiting",
					inputId: "waiting-input",
				}),
				canonicalEvent(
					"turn.completed",
					"reserved",
					{ messageId: "" },
					{ provider: "claude", metadata: { runId: "fresh" } },
				),
			]);
			expect(yield* read.getSessionStatus("reserved")).toBe("busy");
			yield* commit([
				canonicalEvent(
					"turn.completed",
					"reserved",
					{ messageId: "" },
					{ provider: "claude", metadata: { runId: "waiting" } },
				),
			]);
			expect(yield* read.getSessionStatus("reserved")).toBe("idle");
		}).pipe(
			Effect.provide(makePersistenceEffectLayer(":memory:", "test-project"), {
				local: true,
			}),
		),
);

it.effect(
	"rolls a child's pending reservation into its Side Thread without crossing that edge",
	() =>
		Effect.gen(function* () {
			const commit = yield* makeCommitAndSignal;
			const read = yield* ReadQueryEffectTag;
			yield* commit([
				canonicalEvent("session.created", "root", {
					sessionId: "root",
					provider: "claude",
					title: "Root",
				}),
				canonicalEvent("session.created", "side", {
					sessionId: "side",
					provider: "claude",
					title: "Side Thread",
					parentId: "root",
					sideThread: true,
				}),
				canonicalEvent("session.created", "agent", {
					sessionId: "agent",
					provider: "claude",
					title: "Foreground child",
					parentId: "side",
				}),
				canonicalEvent(
					"run.requested",
					"agent",
					{ runId: "child-run", inputId: "child-input" },
					{ metadata: { runId: "child-run" } },
				),
			]);
			// The agent's Run, as SessionActivity reads it (82tn.32.30).
			const activityOf = activityFrom({ running: ["agent"] });
			for (const rows of [
				yield* read.listSessionInfos(scope, { activityOf }),
				(yield* read.readSessionList(scope, {
					familyOf: "root",
					viewed: "side",
					activityOf,
				})).rows.map(({ item }) => item),
			]) {
				expect(rows.find(({ id }) => id === "agent")).toMatchObject({
					status: "busy",
					processing: true,
					attention: "working",
				});
				expect(rows.find(({ id }) => id === "side")).toMatchObject({
					status: "idle",
					processing: true,
					attention: "working",
				});
				const root = rows.find(({ id }) => id === "root");
				expect(root).toMatchObject({ status: "idle", attention: "idle" });
				expect(root).not.toHaveProperty("processing");
			}
		}).pipe(
			Effect.provide(makePersistenceEffectLayer(":memory:", "test-project"), {
				local: true,
			}),
		),
);

it.effect(
	"lists busy and widens a family window from the view, not the row's status",
	() =>
		Effect.gen(function* () {
			const commit = yield* makeCommitAndSignal;
			const read = yield* ReadQueryEffectTag;
			const created = (sessionId: string, parentId?: string) =>
				canonicalEvent("session.created", sessionId, {
					sessionId,
					provider: "claude",
					title: sessionId,
					...(parentId ? { parentId } : {}),
				});
			yield* commit([
				created("root"),
				created("stale", "root"),
				created("live", "root"),
				created("failed"),
				// The row says busy, but no Run holds the session.
				canonicalEvent("session.status", "stale", {
					sessionId: "stale",
					status: "busy",
				}),
				canonicalEvent("session.status", "failed", {
					sessionId: "failed",
					status: "error",
				}),
			]);
			// Only "live" holds an active Run, as SessionActivity reads it (8.1).
			const activityOf = activityFrom({ running: ["live"] });
			const listed = yield* read.listSessionInfos(scope, { activityOf });
			const window = (yield* read.readSessionList(scope, {
				familyOf: "root",
				viewed: "root",
				activityOf,
			})).rows.map(({ item }) => item);
			for (const rows of [listed, window]) {
				expect(rows.find(({ id }) => id === "live")).toMatchObject({
					status: "busy",
				});
				expect(rows.find(({ id }) => id === "root")).toMatchObject({
					status: "idle",
				});
			}
			expect(listed.find(({ id }) => id === "stale")).toMatchObject({
				status: "idle",
			});
			expect(listed.find(({ id }) => id === "failed")).toMatchObject({
				status: "error",
			});
			expect(window.map(({ id }) => id).sort()).toEqual(["live", "root"]);
		}).pipe(
			Effect.provide(makePersistenceEffectLayer(":memory:", "test-project"), {
				local: true,
			}),
		),
);

for (const terminal of ["turn.error", "turn.interrupted"] as const) {
	it.effect(
		`browser inbox pause survives a pre-stop steer's completion after ${terminal} and resolves joined runs and reset order`,
		() =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				const read = yield* ReadQueryEffectTag;
				const sql = yield* SqlClient.SqlClient;
				yield* commit([
					canonicalEvent("session.created", "inbox", {
						sessionId: "inbox",
						provider: "claude",
						title: "Queue",
					}),
					canonicalEvent("input.admitted", "inbox", {
						sessionId: "inbox",
						inputId: "queued",
						delivery: "queue",
						request: { text: "next" },
					}),
					canonicalEvent(
						"run.requested",
						"inbox",
						{ runId: "failed", inputId: "unplaced" },
						{ createdAt: 100 },
					),
					canonicalEvent(
						"run.requested",
						"inbox",
						{ runId: "pending-steer", inputId: "bravo" },
						{ createdAt: 200 },
					),
					canonicalEvent(
						terminal,
						"inbox",
						{ messageId: "", error: "Stopped" },
						{
							provider: "claude",
							metadata: { runId: "failed" },
							createdAt: 300,
						},
					),
				]);
				expect(
					yield* sql`SELECT id FROM turns WHERE session_id = 'inbox'`,
				).toEqual([]);
				expect(yield* read.readInboxState("inbox")).toMatchObject({
					paused: true,
				});
				yield* commit([
					canonicalEvent(
						"run.started",
						"inbox",
						{ requestedRunId: "pending-steer", inputId: "bravo" },
						{ metadata: { runId: "pending-steer" }, createdAt: 400 },
					),
				]);
				expect(yield* read.readInboxState("inbox")).toMatchObject({
					paused: true,
				});
				yield* commit([
					canonicalEvent(
						"turn.completed",
						"inbox",
						{ messageId: "" },
						{
							provider: "claude",
							metadata: { runId: "pending-steer" },
							createdAt: 500,
						},
					),
				]);
				expect(yield* read.readInboxState("inbox")).toMatchObject({
					paused: true,
				});
				yield* commit([
					canonicalEvent("run.requested", "inbox", {
						runId: "active",
						inputId: "active-input",
					}),
					canonicalEvent(
						"run.started",
						"inbox",
						{ requestedRunId: "active", inputId: "active-input" },
						{ metadata: { runId: "active" } },
					),
				]);
				expect(yield* read.readInboxState("inbox")).toMatchObject({
					paused: false,
				});
				yield* commit([
					canonicalEvent("run.requested", "inbox", {
						runId: "steer",
						inputId: "steer-input",
					}),
					canonicalEvent(
						"run.started",
						"inbox",
						{ requestedRunId: "steer", inputId: "steer-input" },
						{ metadata: { runId: "active" } },
					),
					canonicalEvent(
						"turn.error",
						"inbox",
						{ messageId: "", error: "Stopped after steer" },
						{ provider: "claude", metadata: { runId: "active" } },
					),
				]);
				expect(yield* read.readInboxState("inbox")).toMatchObject({
					paused: true,
				});
				yield* commit([
					canonicalEvent("input.admitted", "inbox", {
						sessionId: "inbox",
						inputId: "after-stop",
						delivery: "queue",
						request: { text: "after reset" },
					}),
					canonicalEvent(
						"session.resume_cancelled",
						"inbox",
						{},
						{ metadata: { source: "inbox-reset" } },
					),
				]);
				expect(yield* read.readInboxState("inbox")).toMatchObject({
					paused: false,
				});
			}).pipe(
				Effect.provide(makePersistenceEffectLayer(":memory:", "test-project"), {
					local: true,
				}),
			),
	);
}

// CONTRACT 3.9: only an ordinary Stop pauses, and the inbox drains once the
// active Run ends. A plain End clears only the pause of the turn it ended;
// a failure or ordinary Stop since the handoff keeps main's pause (7.4).
describe("plain End and the inbox pause", () => {
	const plainEnd = canonicalEvent("session.end_requested", "end", {
		providerProcessId: "process",
		stop: null,
	});
	const userStop = canonicalEvent("interrupt.requested", "end", {
		providerProcessId: "process",
	});
	const ended = (type: "turn.error" | "turn.interrupted") =>
		canonicalEvent(
			type,
			"end",
			{ messageId: "", error: "ended" },
			{ provider: "claude", metadata: { runId: "run" }, createdAt: 300 },
		);
	for (const [name, events, paused] of [
		[
			"unpauses when End ends the turn",
			[plainEnd, ended("turn.interrupted")],
			false,
		],
		[
			"keeps a failure before End paused",
			[ended("turn.error"), plainEnd],
			true,
		],
		["keeps a failure after End paused", [plainEnd, ended("turn.error")], true],
		[
			"keeps an interrupt before End paused",
			[ended("turn.interrupted"), plainEnd],
			true,
		],
		[
			"keeps an ordinary Stop paused",
			[userStop, ended("turn.interrupted"), plainEnd],
			true,
		],
	] as const)
		it.effect(name, () =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				const read = yield* ReadQueryEffectTag;
				yield* commit([
					canonicalEvent("session.created", "end", {
						sessionId: "end",
						provider: "claude",
						title: "End",
					}),
					canonicalEvent("input.admitted", "end", {
						sessionId: "end",
						inputId: "sent",
						delivery: "queue",
						request: { text: "first" },
					}),
					canonicalEvent("input.sent", "end", {
						sessionId: "end",
						inputId: "sent",
					}),
					canonicalEvent(
						"run.requested",
						"end",
						{ runId: "run", inputId: "sent" },
						{ createdAt: 100 },
					),
					canonicalEvent(
						"run.started",
						"end",
						{ requestedRunId: "run", inputId: "sent" },
						{ metadata: { runId: "run" }, createdAt: 200 },
					),
					canonicalEvent("input.admitted", "end", {
						sessionId: "end",
						inputId: "queued",
						delivery: "queue",
						request: { text: "next" },
					}),
					...events,
				]);
				expect(yield* read.readInboxState("end")).toMatchObject({ paused });
			}).pipe(
				Effect.provide(makePersistenceEffectLayer(":memory:", "test-project"), {
					local: true,
				}),
			),
		);
});

describe("typed session row derivations", () => {
	// Unread is the generated column alone (ADR-0004, Scope).
	it.effect("takes unread from the generated column", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("manual");
			const sql = yield* SqlClient.SqlClient;
			const [row] =
				yield* sql<SessionRow>`SELECT * FROM sessions WHERE id = 'manual'`;
			if (!row) throw new Error("expected session");
			expect(
				sessionRowsToSessionInfoList([
					{ ...row, unread: 1, last_turn_end_version: 3 },
				])[0],
			).toMatchObject({
				unread: true,
				lastTurnEndVersion: 3,
				attention: "done-unread",
			});
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"rolls live background work into root attention without changing status",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("root");
				yield* seedSession("child", { parentId: "root" });
				const sql = yield* SqlClient.SqlClient;
				const rows = yield* sql<SessionRow>`SELECT * FROM sessions ORDER BY id`;
				const tasks = [
					{
						id: "agent-1",
						type: "local_agent",
						description: "Audit auth",
						firstSeenAt: 100,
					},
				];
				const converted = sessionRowsToSessionInfoList(rows, {
					parentMap: new Map([["child", "root"]]),
					backgroundOf: (id) =>
						id === "child" ? { work: "working", tasks } : undefined,
					activityOf: activityFrom({ background: { child: "work" } }),
				});
				for (const item of converted) {
					expect(item).toMatchObject({
						status: "idle",
						processing: true,
						attention: "working",
					});
				}
				expect(converted.find((item) => item.id === "child")).toMatchObject({
					backgroundWork: "working",
					backgroundTasks: tasks,
				});
				expect(converted.find((item) => item.id === "root")).not.toHaveProperty(
					"backgroundTasks",
				);
				expect(sessionRowsToSessionInfoList(rows)[0]).not.toHaveProperty(
					"backgroundTasks",
				);
				const priority = sessionRowsToSessionInfoList(rows, {
					backgroundOf: () => ({ work: "working", tasks }),
					activityOf: activityFrom({
						background: { root: "work", child: "work" },
					}),
					pendingPermissionCounts: new Map([["child", 1]]),
				});
				expect(priority.find((item) => item.id === "child")).toMatchObject({
					attention: "needs-approval",
					processing: true,
				});
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"carries monitoring tasks through list and subscription reads",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("monitor");
				yield* seedSession("idle");
				yield* projectSidebar();
				const tasks = [
					{
						id: "watch-1",
						type: "local_bash",
						description: "Watch tests",
						firstSeenAt: 100,
					},
				];
				const options = {
					backgroundOf: (id: string) =>
						id === "monitor"
							? { work: "monitoring" as const, tasks }
							: undefined,
					activityOf: activityFrom({ background: { monitor: "monitoring" } }),
				};
				const readQuery = yield* makeReadQueryEffect;
				const lists = [
					yield* readQuery.listSessionInfos(scope, options),
					(yield* readQuery.readSessionList(scope, options)).rows.map(
						(row) => row.item,
					),
				];
				for (const list of lists) {
					const monitor = list.find((row) => row.id === "monitor");
					expect(monitor).toMatchObject({
						status: "idle",
						attention: "monitoring",
						backgroundWork: "monitoring",
						backgroundTasks: tasks,
					});
					expect(monitor).not.toHaveProperty("processing");
					expect(list.find((row) => row.id === "idle")).not.toHaveProperty(
						"backgroundTasks",
					);
				}
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	// A background child's busy status must not turn its idle parent Working.
	// Suppressing every child would hide a foreground sibling or the parent's
	// own busy/retry status; sidebar and family reads must make the same choice.
	it.effect(
		"keeps background child turns busy while the parent monitors without hiding foreground siblings",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("monitor");
				yield* seedSession("agent", { parentId: "monitor" });
				yield* seedSession("foreground", { parentId: "monitor" });
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE sessions SET status = 'busy' WHERE id = 'agent'`;
				const tasks = [
					{
						id: "agent-1",
						type: "local_agent",
						description: "Audit auth",
						firstSeenAt: 100,
						childSessionId: "agent",
					},
				];
				const backgroundOf = (id: string) =>
					id === "monitor" ? { work: "monitoring" as const, tasks } : undefined;
				const readQuery = yield* makeReadQueryEffect;
				for (const [status, siblingStatus, attention] of [
					["idle", "idle", "monitoring"],
					["idle", "busy", "working"],
					["busy", "idle", "working"],
					["retry", "idle", "working"],
				] as const) {
					yield* sql`UPDATE sessions SET status = ${status} WHERE id = 'monitor'`;
					yield* sql`UPDATE sessions SET status = ${siblingStatus} WHERE id = 'foreground'`;
					yield* projectSidebar();
					// Each busy session's Run, as SessionActivity reads it (82tn.32.30).
					const options = {
						backgroundOf,
						activityOf: activityFrom({
							running: [
								"agent",
								...(status === "idle" ? [] : ["monitor"]),
								...(siblingStatus === "idle" ? [] : ["foreground"]),
							],
							background: { monitor: "monitoring" },
						}),
					};
					const lists = [
						yield* readQuery.listSessionInfos(scope, options),
						(yield* readQuery.readSessionList(scope, options)).rows.map(
							(row) => row.item,
						),
						(yield* readQuery.readSessionList(scope, {
							...options,
							familyOf: "monitor",
						})).rows.map((row) => row.item),
					];
					for (const list of lists) {
						const parent = list.find((row) => row.id === "monitor");
						// A retry is busy: the view knows a Run, not why it waits (`retrying` says why).
						expect(parent).toMatchObject({
							status: status === "retry" ? "busy" : status,
							attention,
							backgroundTasks: tasks,
						});
						if (attention === "monitoring")
							expect(parent).not.toHaveProperty("processing");
						else expect(parent?.processing).toBe(true);
					}
					expect(lists[0]?.find((row) => row.id === "agent")).toMatchObject({
						status: "busy",
						attention: "working",
						processing: true,
					});
				}
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"derives approval, reply, error, working, unread and idle in priority order",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("priority");
				const sql = yield* SqlClient.SqlClient;
				const rows =
					yield* sql<SessionRow>`SELECT * FROM sessions WHERE id = 'priority'`;
				const row = rows[0];
				if (!row) throw new Error("expected session");
				const unread = { ...row, unread: 1 };
				const attention = (
					value: SessionRow,
					options: Parameters<typeof sessionRowsToSessionInfoList>[1] = {},
				) => sessionRowsToSessionInfoList([value], options)[0]?.attention;
				expect(attention(unread)).toBe("done-unread");
				expect(attention({ ...unread, unread: 0 })).toBe("idle");
				// Working is the activity view's answer, never the row's status (82tn.32.30).
				const running = activityFrom({ running: ["priority"] });
				expect(attention(unread, { activityOf: running })).toBe("working");
				expect(attention({ ...unread, status: "busy" })).toBe("done-unread");
				expect(
					attention(
						{ ...unread, last_turn_error_at: 5 },
						{ activityOf: running },
					),
				).toBe("error");
				expect(
					attention(
						{ ...unread, status: "busy", last_turn_error_at: 5 },
						{ pendingQuestionCounts: new Map([["priority", 1]]) },
					),
				).toBe("needs-reply");
				expect(
					attention(
						{ ...unread, status: "busy", last_turn_error_at: 5 },
						{
							pendingQuestionCounts: new Map([["priority", 1]]),
							pendingPermissionCounts: new Map([["priority", 1]]),
						},
					),
				).toBe("needs-approval");
				const counts = sessionRowsToSessionInfoList([row], {
					pendingQuestionCounts: new Map([["priority", 2]]),
					pendingPermissionCounts: new Map([["priority", 3]]),
				})[0];
				expect(counts).toMatchObject({
					pendingQuestionCount: 2,
					pendingPermissionCount: 3,
				});
				expect(sessionRowsToSessionInfoList([row])[0]).not.toHaveProperty(
					"pendingQuestionCount",
				);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"rolls nested descendant activity and counts into the root before choosing attention",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("root");
				yield* seedSession("child", { parentId: "root" });
				yield* seedSession("grandchild", { parentId: "child" });
				const sql = yield* SqlClient.SqlClient;
				const rows = yield* sql<SessionRow>`SELECT * FROM sessions ORDER BY id`;
				const options = {
					parentMap: new Map([
						["child", "root"],
						["grandchild", "child"],
					]),
					statuses: { grandchild: { type: "busy" } },
					activityOf: activityFrom({ running: ["grandchild"] }),
					pendingQuestionCounts: new Map([["child", 1]]),
					pendingPermissionCounts: new Map([["grandchild", 2]]),
				};
				const converted = sessionRowsToSessionInfoList(rows, options);
				expect(converted.find((row) => row.id === "root")).toMatchObject({
					processing: true,
					pendingQuestionCount: 1,
					pendingPermissionCount: 2,
					attention: "needs-approval",
				});
				expect(
					converted.find((row) => row.id === "child")?.pendingQuestionCount,
				).toBe(1);
				expect(
					converted.find((row) => row.id === "grandchild")
						?.pendingPermissionCount,
				).toBe(2);
				expect(
					converted.find((row) => row.id === "child")?.processing,
				).toBeUndefined();
				expect(
					converted.find((row) => row.id === "child")?.pendingPermissionCount,
				).toBeUndefined();
				const root = rows.find((row) => row.id === "root");
				if (!root) throw new Error("expected root row");
				expect(sessionRowsToSessionInfoList([root], options)[0]).toEqual(
					converted.find((row) => row.id === "root"),
				);
				const familyOptions = {
					statuses: options.statuses,
					pendingQuestionCounts: options.pendingQuestionCounts,
					pendingPermissionCounts: options.pendingPermissionCounts,
				};
				expect(
					sessionRowsToSessionInfoList(rows, familyOptions).find(
						(row) => row.id === "root",
					)?.pendingPermissionCount,
				).toBeUndefined();
				const errorRoot = {
					...root,
					last_turn_error_at: 1,
					last_message_at: 2,
				};
				expect(
					sessionRowsToSessionInfoList([errorRoot], {
						...options,
						pendingPermissionCounts: new Map(),
					})[0]?.attention,
				).toBe("needs-reply");
				expect(
					sessionRowsToSessionInfoList([errorRoot], {
						...options,
						pendingPermissionCounts: new Map(),
						pendingQuestionCounts: new Map(),
					})[0]?.attention,
				).toBe("error");
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"only prompts cross a Side Thread edge, including on root-only lists",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("root");
				yield* seedSession("side", { parentId: "root" });
				yield* seedSession("agent", { parentId: "side" });
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE sessions SET side_thread = 1 WHERE id = 'side'`;
				const rows = yield* sql<SessionRow>`SELECT * FROM sessions ORDER BY id`;
				const parentMap = new Map([
					["side", "root"],
					["agent", "side"],
				]);
				const options = {
					parentMap,
					sideThreadIds: new Set(["side"]),
					statuses: { agent: { type: "retry" } },
					unreadSessionIds: new Set(["side", "agent"]),
					backgroundOf: (id: string) =>
						id === "agent"
							? { work: "working" as const, tasks: [] }
							: undefined,
					activityOf: activityFrom({
						running: ["agent"],
						background: { agent: "work" },
					}),
				};
				const rootRows = rows.filter((row) => row.id === "root");
				for (const selected of [rows, rootRows]) {
					const root = sessionRowsToSessionInfoList(selected, options).find(
						(row) => row.id === "root",
					);
					expect(root?.attention).toBe("idle");
					expect(root?.processing).toBeUndefined();
					expect(root?.unread).toBeUndefined();
					const prompted = sessionRowsToSessionInfoList(selected, {
						...options,
						pendingQuestionCounts: new Map([["side", 1]]),
						pendingPermissionCounts: new Map([["agent", 2]]),
					}).find((row) => row.id === "root");
					expect(prompted).toMatchObject({
						attention: "needs-approval",
						pendingQuestionCount: 1,
						pendingPermissionCount: 2,
					});
					expect(prompted?.processing).toBeUndefined();
				}
				const side = sessionRowsToSessionInfoList(rows, options).find(
					(row) => row.id === "side",
				);
				expect(side).toMatchObject({ attention: "working", processing: true });
				const unread = sessionRowsToSessionInfoList(rows, {
					...options,
					backgroundOf: () => undefined,
					activityOf: activityFrom({}),
				}).find((row) => row.id === "side");
				expect(unread?.attention).toBe("done-unread");
				const monitoring = sessionRowsToSessionInfoList(rootRows, {
					...options,
					backgroundOf: () => ({ work: "monitoring", tasks: [] }),
					activityOf: activityFrom({
						background: {
							root: "monitoring",
							side: "monitoring",
							agent: "monitoring",
						},
					}),
				})[0];
				// The root's own monitoring remains visible; only descendant monitoring is blocked.
				expect(monitoring?.attention).toBe("monitoring");
				const readQuery = yield* makeReadQueryEffect;
				yield* sql`UPDATE sessions SET status = 'busy', last_turn_end_version = 1 WHERE id = 'side'`;
				expect(
					(yield* readQuery.listSessionInfos(scope, { roots: true }))[0]
						?.attention,
				).toBe("idle");
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"prompts cross every Side Thread ancestor while activity stops at the nearest",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("root");
				yield* seedSession("outer", { parentId: "root" });
				yield* seedSession("middle", { parentId: "outer" });
				yield* seedSession("inner", { parentId: "middle" });
				yield* seedSession("agent", { parentId: "inner" });
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE sessions SET side_thread = 1 WHERE id IN ('outer', 'inner')`;
				const rows = yield* sql<SessionRow>`SELECT * FROM sessions ORDER BY id`;
				const options = {
					parentMap: new Map([
						["outer", "root"],
						["middle", "outer"],
						["inner", "middle"],
						["agent", "inner"],
					]),
					sideThreadIds: new Set(["outer", "inner"]),
					activityOf: activityFrom({ running: ["agent"] }),
					unreadSessionIds: new Set(["agent"]),
				};
				const prompted = sessionRowsToSessionInfoList(rows, {
					...options,
					pendingQuestionCounts: new Map([["agent", 1]]),
					pendingPermissionCounts: new Map([["inner", 2]]),
				});
				for (const id of ["root", "outer", "inner"]) {
					expect(prompted.find((row) => row.id === id)).toMatchObject({
						attention: "needs-approval",
						pendingQuestionCount: 1,
						pendingPermissionCount: 2,
					});
				}
				for (const id of ["root", "outer"]) {
					expect(
						prompted.find((row) => row.id === id)?.processing,
					).toBeUndefined();
					expect(prompted.find((row) => row.id === id)?.unread).toBeUndefined();
				}
				expect(prompted.find((row) => row.id === "inner")?.processing).toBe(
					true,
				);
				const unread = sessionRowsToSessionInfoList(rows, {
					...options,
					activityOf: activityFrom({}),
				});
				expect(unread.find((row) => row.id === "inner")?.attention).toBe(
					"done-unread",
				);
				for (const id of ["root", "outer"]) {
					expect(unread.find((row) => row.id === id)?.attention).toBe("idle");
				}
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it("keeps a timed or indefinite snooze until its wake, and the wake until it is unsnoozed", () => {
		const row = {
			snoozed_at: 10,
			snoozed_until: 30,
			woken_at: null,
			woken_reason: null,
		};
		expect(deriveSessionSnooze(row, 29)).toEqual({
			snoozedAt: 10,
			snoozedUntil: 30,
		});
		expect(deriveSessionSnooze(row, 30)).toEqual({
			wokenAt: 30,
			wokeBecause: "time",
		});
		// Seen or not, a wake shows until opening the session unsnoozes it.
		expect(deriveSessionSnooze(row, 1_000)).toEqual({
			wokenAt: 30,
			wokeBecause: "time",
		});
		expect(deriveSessionSnooze({ ...row, snoozed_until: null }, 100)).toEqual({
			snoozedAt: 10,
		});
		expect(
			deriveSessionSnooze(
				{ ...row, woken_at: 25, woken_reason: "approval" },
				29,
			),
		).toEqual({ wokenAt: 25, wokeBecause: "approval" });
		expect(deriveSessionSnooze({ ...row, snoozed_at: null }, 30)).toEqual({});
	});

	it.effect("carries settled and pinned timestamps and omits NULL values", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("settled");
			yield* seedSession("plain");
			const sql = yield* SqlClient.SqlClient;
			yield* sql`UPDATE sessions SET settled_at = 10, pinned_at = 20 WHERE id = 'settled'`;
			const rows = yield* sql<SessionRow>`SELECT * FROM sessions ORDER BY id`;
			const converted = sessionRowsToSessionInfoList(rows);
			expect(converted.find((row) => row.id === "settled")).toMatchObject({
				settledAt: 10,
				pinnedAt: 20,
			});
			expect(converted.find((row) => row.id === "plain")).not.toHaveProperty(
				"settledAt",
			);
			expect(converted.find((row) => row.id === "plain")).not.toHaveProperty(
				"pinnedAt",
			);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("ReadQueryEffect snapshot consistency", () => {
	for (const source of ["session list", "transcript"] as const) {
		it(`${source} keeps rows and counter at one committed version during a concurrent deletion`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "conduit-snapshot-"));
			const filename = join(dir, "events.db");
			const writer = new Database(filename);
			writer.pragma("journal_mode = WAL");
			let deleteAfterCounter = false;
			const layer = EffectSqliteClient.layer({
				filename,
				transformResultNames: (name) => {
					// Interleave a real second connection after the counter SELECT
					// returns, before the read continues to its rows.
					if (name === "value" && deleteAfterCounter) {
						deleteAfterCounter = false;
						writer.transaction(() => {
							// The session projector tombstones the family it removes.
							writer.exec(
								"DELETE FROM messages; DELETE FROM sessions; UPDATE session_sidebar SET row = NULL, version = 6",
							);
							writer.exec(
								"UPDATE read_model_counter SET value = 6 WHERE id = 1",
							);
						})();
					}
					return name;
				},
			});
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						yield* makeEffectSqlMigrator();
						yield* seedSession("B");
						const sql = yield* SqlClient.SqlClient;
						yield* sql`UPDATE sessions SET version = 5 WHERE id = 'B'`;
						yield* projectSidebar(5);
						yield* sql`INSERT INTO messages
						(id, session_id, role, text, created_at, updated_at, version)
						VALUES ('mB', 'B', 'user', 'Before deletion', 1, 1, 5)`;
						yield* sql`UPDATE read_model_counter SET value = 5 WHERE id = 1`;
						const readQuery = yield* makeReadQueryEffect;
						const snapshot =
							source === "session list"
								? readQuery.readSessionList(scope).pipe(
										Effect.map(({ rows, version }) => ({
											ids: rows.map(({ item }) => item.id),
											version,
										})),
									)
								: readQuery.readSessionTranscript("B").pipe(
										Effect.map(({ messages, version }) => ({
											ids: messages.map((message) => message.id),
											version,
										})),
									);
						deleteAfterCounter = true;
						expect(yield* snapshot).toEqual({
							ids: [source === "session list" ? "B" : "mB"],
							version: 5,
						});
						expect(deleteAfterCounter).toBe(false);
						expect(yield* snapshot).toEqual({ ids: [], version: 6 });
					}).pipe(Effect.provide(layer)),
				);
			} finally {
				writer.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}
});

function seedSession(
	sessionId: string,
	options: {
		title?: string;
		status?: string;
		updatedAt?: number;
		parentId?: string;
	} = {},
) {
	return Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`
			INSERT INTO sessions
			(id, project_id, provider, title, status, parent_id, created_at, updated_at)
			VALUES (
				${sessionId},
				'test-project',
				'claude',
				${options.title ?? "Test"},
				${options.status ?? "idle"},
				${options.parentId ?? null},
				${options.updatedAt ?? 1},
				${options.updatedAt ?? 1}
			)`;
	});
}

/** What the projectors keep for rows these tests insert directly. */
function projectSidebar(version = 0) {
	return Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`UPDATE sessions SET project_id = 'test-project' WHERE project_id IS NULL`;
		// Roots first, so each child finds its parent's root.
		const rows = yield* sql<{ id: string }>`
			SELECT id FROM sessions ORDER BY parent_id IS NOT NULL`;
		for (const { id } of rows) yield* rerootSession(id);
		yield* refreshSidebar(
			rows.map(({ id }) => id),
			version,
		);
	});
}

describe("ReadQueryEffect.listSessions", () => {
	it.effect(
		"uses the same archive filters for settled search rows and totals",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				for (const id of ["live", "archived", "pinned", "active"])
					yield* seedSession(id, { title: "Match" });
				yield* seedSession("child", { title: "Match", parentId: "archived" });
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE sessions SET settled_at = 10 WHERE id != 'active'`;
				yield* sql`UPDATE sessions SET archived_at = 20 WHERE id = 'archived'`;
				yield* sql`UPDATE sessions SET pinned_at = 11 WHERE id = 'pinned'`;
				yield* projectSidebar();
				const readQuery = yield* makeReadQueryEffect;
				for (const { archiveFilter, expected } of [
					{ archiveFilter: { excludeArchived: true }, expected: ["live"] },
					{
						archiveFilter: { excludeArchived: false },
						expected: ["archived", "child", "live"],
					},
					{ archiveFilter: {}, expected: ["archived", "child", "live"] },
					{ archiveFilter: { archivedOnly: true }, expected: ["archived"] },
				]) {
					const options = { titleQuery: "match", ...archiveFilter };
					const rows = yield* readQuery.listSessions(scope, options);
					expect(
						rows
							.filter(
								(row) => row.settled_at !== null && row.pinned_at === null,
							)
							.map((row) => row.id)
							.sort(),
					).toEqual(expected);
					expect(yield* readQuery.countSettledSessions(scope, options)).toBe(
						expected.length,
					);
				}
			}).pipe(Effect.provide(testLayer)),
	);

	it.effect(
		"counts the full settled shelf with project, root, and literal title filters",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				for (const id of [
					"settled",
					"literal",
					"pinned",
					"active",
					"other",
					"deleted",
				])
					yield* seedSession(id, {
						title: id === "literal" ? "Alpha %_done\\now" : "Alpha ordinary",
					});
				yield* seedSession("child", { parentId: "settled" });
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE sessions SET settled_at = 10 WHERE id != 'active'`;
				yield* sql`UPDATE sessions SET pinned_at = 11 WHERE id = 'pinned'`;
				yield* sql`UPDATE sessions SET project_id = 'other-project' WHERE id = 'other'`;
				yield* sql`DELETE FROM sessions WHERE id = 'deleted'`;
				const readQuery = yield* makeReadQueryEffect;
				expect(
					yield* readQuery.countSettledSessions(scope, { roots: true }),
				).toBe(2);
				expect(yield* readQuery.countSettledSessions(scope)).toBe(3);
				expect(
					yield* readQuery.countSettledSessions(scope, {
						roots: true,
						titleQuery: "ALPHA",
					}),
				).toBe(2);
				expect(
					yield* readQuery.countSettledSessions(scope, {
						roots: true,
						titleQuery: "%_done\\",
					}),
				).toBe(1);
				expect(
					yield* readQuery.countSettledSessions(scope, {
						roots: true,
						titleQuery: "missing",
					}),
				).toBe(0);
				expect(
					yield* readQuery.countSettledSessions(
						{ projectIds: ["other-project"] },
						{ roots: true },
					),
				).toBe(1);
			}).pipe(Effect.provide(testLayer)),
	);

	it.effect("applies deterministic keyset paging, roots, and limits", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("z", { updatedAt: 300 });
			yield* seedSession("y", { updatedAt: 200 });
			yield* seedSession("x", { updatedAt: 200, parentId: "z" });
			yield* seedSession("a", { updatedAt: 200 });
			yield* seedSession("w", { updatedAt: 100 });
			const readQuery = yield* makeReadQueryEffect;

			expect(
				(yield* readQuery.listSessions(scope)).map((row) => row.id),
			).toEqual(["z", "y", "x", "a", "w"]);
			expect(
				(yield* readQuery.listSessions(scope, {
					roots: true,
					limit: 2,
				})).map((row) => row.id),
			).toEqual(["z", "y"]);
			expect(
				(yield* readQuery.listSessions(scope, {
					before: { at: 200, id: "y" },
					limit: 2,
				})).map((row) => row.id),
			).toEqual(["x", "a"]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"searches ASCII case-insensitively and escapes LIKE wildcards",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("literal", {
					title: "Alpha 100%_done\\now",
					updatedAt: 3,
				});
				yield* seedSession("case-match", {
					title: "alpha ordinary",
					updatedAt: 2,
				});
				yield* seedSession("wildcard-decoy", {
					title: "Alpha 100XYdone-now",
					updatedAt: 1,
				});
				const readQuery = yield* makeReadQueryEffect;

				expect(
					(yield* readQuery.listSessions(scope, { titleQuery: "ALPHA" })).map(
						(row) => row.id,
					),
				).toEqual(["literal", "case-match", "wildcard-decoy"]);
				expect(
					(yield* readQuery.listSessions(scope, {
						titleQuery: "%_done\\",
					})).map((row) => row.id),
				).toEqual(["literal"]);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("ReadQueryEffect session lookups", () => {
	it.effect(
		"restores only running Claude question tools with stored inputs",
		() => {
			const services = PendingInteractionServiceLive;
			return Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("claude-session");
				yield* seedSession("opencode-session");
				yield* seedSession("abandoned-session");
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE sessions SET provider = 'opencode' WHERE id = 'opencode-session'`;
				for (const [sessionId, status] of [
					["claude-session", "running"],
					["claude-session", "completed"],
					["opencode-session", "running"],
					["abandoned-session", "running"],
				] as const) {
					const messageId = `${sessionId}-${status}`;
					yield* sql`INSERT INTO messages (id, session_id, role, text, is_streaming, created_at, updated_at)
					VALUES (${messageId}, ${sessionId}, 'assistant', '', 0, 1, 1)`;
					yield* sql`INSERT INTO message_parts
					(id, message_id, type, tool_name, call_id, input, status, sort_order, created_at, updated_at, ended_at)
					VALUES (${`part-${messageId}`}, ${messageId}, 'tool', 'AskUserQuestion', ${`toolu-${messageId}`},
						${JSON.stringify({ questions: [{ question: "Which colour?", header: "Colour", options: [{ label: "red" }], multiSelect: false }] })},
						${status}, 0, 1, 1, ${status === "completed" ? 1 : null})`;
				}
				// The user moved on after this question, so it must not come back.
				yield* sql`INSERT INTO messages (id, session_id, role, text, is_streaming, created_at, updated_at)
				VALUES ('abandoned-later', 'abandoned-session', 'user', 'never mind', 0, 2, 2)`;
				const readQuery = yield* makeReadQueryEffect;
				if (!readQuery.getPendingClaudeQuestionTool)
					return yield* Effect.fail(new Error("Missing question lookup"));
				expect(
					yield* readQuery.getPendingClaudeQuestionTool(
						"claude-session",
						"toolu-claude-session-running",
					),
				).toMatchObject({
					id: "part-claude-session-running",
					message_id: "claude-session-running",
				});
				yield* restoreClaudeQuestionsFromStore.pipe(
					Effect.provideService(ReadQueryEffectTag, readQuery),
					Effect.provideService(
						EventStoreEffectTag,
						yield* makeEventStoreEffect.pipe(
							Effect.provideService(PersistenceProjectTag, {
								projectId: "test-project",
							}),
						),
					),
				);
				const pending = yield* PendingInteractionServiceTag;
				expect(yield* pending.listPendingQuestions()).toMatchObject([
					{
						requestId: "toolu-claude-session-running",
						toolCallId: "toolu-claude-session-running",
						recovered: true,
						questions: [
							{
								question: "Which colour?",
								header: "Colour",
								options: [{ label: "red" }],
								multiSelect: false,
							},
						],
					},
				]);
			}).pipe(
				Effect.provide(Layer.mergeAll(testLayer, services), { local: true }),
			);
		},
	);
	it.effect("reads one session's status", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1", { status: "idle" });
			yield* seedSession("s2", { status: "busy" });
			const readQuery = yield* makeReadQueryEffect;

			expect(yield* readQuery.getSessionStatus("s2")).toBe("busy");
			expect(yield* readQuery.getSessionStatus("nonexistent")).toBeUndefined();
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("reads every session's status alongside its provider", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			const sql = yield* SqlClient.SqlClient;
			yield* sql`INSERT INTO sessions (id, provider, title, status, created_at, updated_at)
				VALUES ('opencode-1', 'opencode', 'OpenCode', 'busy', 1, 1),
					('claude-1', 'claude', 'Claude', 'busy', 2, 2),
					('unknown-1', 'unknown', 'Unknown', 'idle', 3, 3)`;
			yield* sql`UPDATE sessions SET project_id = 'test-project' WHERE project_id IS NULL`;
			const readQuery = yield* makeReadQueryEffect;
			expect(
				yield* readQuery.getAllSessionStatusesWithProviders(scope),
			).toEqual([
				{ id: "opencode-1", status: "busy", provider: "opencode" },
				{ id: "claude-1", status: "busy", provider: "claude" },
				{ id: "unknown-1", status: "idle", provider: "unknown" },
			]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("lists nothing for an empty store", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			const readQuery = yield* makeReadQueryEffect;
			expect(yield* readQuery.listSessions(scope)).toEqual([]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("ReadQueryEffect session families", () => {
	it.effect(
		"finds the root from a grandchild and returns every descendant only once",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("root", { updatedAt: 5 });
				yield* seedSession("child", { parentId: "root", updatedAt: 4 });
				yield* seedSession("grandchild", { parentId: "child", updatedAt: 3 });
				yield* seedSession("sibling", { parentId: "root", updatedAt: 2 });
				yield* seedSession("unrelated");
				const readQuery = yield* makeReadQueryEffect;
				const expected = ["root", "child", "grandchild", "sibling"];
				const familyIds = (familyOf: string) =>
					readQuery
						.readSessionList(scope, { familyOf })
						.pipe(Effect.map(({ rows }) => rows.map((row) => row.item.id)));
				expect(yield* familyIds("grandchild")).toEqual(expected);
				expect(yield* familyIds("root")).toEqual(expected);
				expect(yield* familyIds("missing")).toEqual([]);
				// Lineage is the child edges only; roots and unrelated rows carry none.
				expect(yield* readQuery.getSessionLineage(scope)).toEqual(
					expect.arrayContaining([
						{ id: "child", parent_id: "root", side_thread: 0 },
						{ id: "grandchild", parent_id: "child", side_thread: 0 },
						{ id: "sibling", parent_id: "root", side_thread: 0 },
					]),
				);
				expect(yield* readQuery.getSessionLineage(scope)).toHaveLength(3);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"looks up family rows through indexes without scanning sessions",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("root");
				yield* seedSession("child", { parentId: "root" });
				yield* seedSession("grandchild", { parentId: "child" });
				for (let i = 0; i < 100; i++) yield* seedSession(`unrelated-${i}`);
				const sql = yield* SqlClient.SqlClient;
				const plan = (yield* sql.unsafe<{ detail: string }>(
					`EXPLAIN QUERY PLAN ${sessionFamilyWindowQuery}`,
					["grandchild", 0, Number.MAX_SAFE_INTEGER],
				)).map((row) => row.detail);

				expect(plan.some((step) => /\bSCAN (?:s|sessions)\b/i.test(step))).toBe(
					false,
				);
				expect(plan).toContain(
					"SEARCH s USING INDEX idx_sessions_parent (parent_id=?)",
				);
				expect(plan).toContain(
					"SEARCH s USING INDEX sqlite_autoindex_sessions_1 (id=?)",
				);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("returns an empty lineage snapshot for an empty store", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			const readQuery = yield* makeReadQueryEffect;
			expect(yield* readQuery.getSessionLineage(scope)).toEqual([]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("the status poller's stranded children", () => {
	it.effect(
		"finds busy task children of idle parents with their task and runtime owner",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				const sql = yield* SqlClient.SqlClient;
				const link = (
					sessionId: string,
					child: string,
					taskId: string | undefined,
				) =>
					Effect.gen(function* () {
						yield* sql`INSERT INTO messages (id, session_id, role, text, created_at, updated_at)
							VALUES (${`m-${child}`}, ${sessionId}, 'assistant', '', 1, 1)`;
						yield* sql`INSERT INTO message_parts
							(id, message_id, type, tool_name, sort_order, created_at, updated_at, metadata)
							VALUES (${`p-${child}`}, ${`m-${child}`}, 'tool', 'Bash', 0, 1, 1,
								${JSON.stringify({ childSessionId: child, providerTaskId: taskId })})`;
					});
				yield* seedSession("root", { status: "idle" });
				yield* seedSession("turning", { status: "busy" });
				yield* seedSession("claude-subagent-bg", {
					status: "busy",
					parentId: "root",
				});
				yield* link("root", "claude-subagent-bg", "t-bg");
				yield* seedSession("claude-subagent-agent", {
					status: "idle",
					parentId: "root",
				});
				yield* seedSession("claude-subagent-shell", {
					status: "busy",
					parentId: "claude-subagent-agent",
				});
				yield* link(
					"claude-subagent-agent",
					"claude-subagent-shell",
					"t-shell",
				);
				// Its parent's turn is in flight: a foreground task, never listed.
				yield* seedSession("claude-subagent-fg", {
					status: "busy",
					parentId: "turning",
				});
				yield* link("turning", "claude-subagent-fg", "t-fg");
				yield* seedSession("claude-subagent-untasked", {
					status: "busy",
					parentId: "root",
				});
				yield* link("root", "claude-subagent-untasked", undefined);
				yield* seedSession("claude-subagent-done", {
					status: "idle",
					parentId: "root",
				});
				yield* link("root", "claude-subagent-done", "t-done");

				const rows = yield* strandedChildren(scope);
				expect([...rows].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
					{ id: "claude-subagent-bg", task_id: "t-bg", owner_id: "root" },
					{
						id: "claude-subagent-shell",
						task_id: "t-shell",
						owner_id: "root",
					},
				]);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("ReadQueryEffect idle corrections", () => {
	it.effect(
		"never offer to correct a session the ledger says may still act (82tn.32.30)",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				const sql = yield* SqlClient.SqlClient;
				yield* seedSession("root", { status: "idle" });
				for (const [child, state] of [
					["quiet-child", "Quiescent"],
					["open-child", "Open"],
				] as const) {
					yield* seedSession(child, { status: "busy", parentId: "root" });
					yield* sql`INSERT INTO messages (id, session_id, role, text, created_at, updated_at)
						VALUES (${`m-${child}`}, 'root', 'assistant', '', 1, 1)`;
					yield* sql`INSERT INTO message_parts
						(id, message_id, type, tool_name, sort_order, created_at, updated_at, metadata)
						VALUES (${`p-${child}`}, ${`m-${child}`}, 'tool', 'Bash', 0, 1, 1,
							${JSON.stringify({ childSessionId: child, providerTaskId: `t-${child}` })})`;
					yield* sql`INSERT INTO run_ledger_sessions (session_id, provider, state)
						VALUES (${child}, 'claude', ${state})`;
				}
				const readQuery = yield* makeReadQueryEffect;
				// 8.3 (2849): the status poller's idle corrections ask whether anything may act.
				expect((yield* strandedChildren(scope)).map(({ id }) => id)).toEqual([
					"quiet-child",
				]);
				expect(
					(yield* readQuery.getSessionsForReconciliation(scope, [])).map(
						({ id }) => id,
					),
				).toEqual(["quiet-child"]);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("auto-archive facts", () => {
	it.effect(
		"a family the ledger says may act has pending work; a stale busy row does not (82tn.32.30)",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				const sql = yield* SqlClient.SqlClient;
				for (const [root, child, status, state] of [
					["open-root", "open-child", "idle", "Open"],
					["stale-root", "stale-child", "busy", "Quiescent"],
				] as const) {
					yield* seedSession(root);
					yield* seedSession(child, { status, parentId: root });
					yield* sql`UPDATE sessions SET root_id = ${root}, settled_at = 1 WHERE id IN (${root}, ${child})`;
					yield* sql`INSERT INTO run_ledger_sessions (session_id, provider, state)
						VALUES (${child}, 'claude', ${state})`;
				}
				// 8.3 (2849): archive asks whether anything in the family may act.
				const facts = yield* readPersistedAutoArchiveFacts("test-project", 2);
				expect(
					Object.fromEntries(
						[...facts].map(([id, fact]) => [id, fact.hasPendingWork]),
					),
				).toEqual({ "open-root": true, "stale-root": false });
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"a notice no clock records still counts where it decides the archive",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				const sql = yield* SqlClient.SqlClient;
				// Ledger notices land outside any turn and leave last_message_at behind.
				for (const [root, noticeAt] of [
					["fresh", 90],
					["unarchived", 50],
				] as const) {
					yield* seedSession(root);
					yield* sql`UPDATE sessions SET root_id = id, settled_at = 1 WHERE id = ${root}`;
					yield* sql`INSERT INTO messages (id, session_id, role, text, created_at, updated_at)
						VALUES (${`notice-${root}`}, ${root}, 'assistant', '', ${noticeAt}, ${noticeAt})`;
				}
				yield* sql`UPDATE sessions SET unarchived_at = 40 WHERE id = 'unarchived'`;
				const archives = (facts: Map<string, AutoArchiveFacts>, id: string) => {
					const fact = facts.get(id);
					return fact !== undefined && shouldArchiveIdleSession(fact, 100, 20);
				};
				// setSessionArchived's recheck before archiving.
				expect(
					archives(
						yield* readPersistedAutoArchiveFacts("test-project", 100, "fresh"),
						"fresh",
					),
				).toBe(false);
				// The sweep compares an unarchived family's activity to its unarchive time.
				expect(
					archives(
						yield* readPersistedAutoArchiveFacts("test-project", 100),
						"unarchived",
					),
				).toBe(true);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("ReadQueryEffect.countPendingApprovalsBySession", () => {
	it.effect("counts pending approvals by session and type", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			yield* seedSession("s2");
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO pending_approvals
				(id, session_id, type, status, created_at)
				VALUES
				('p1', 's1', 'permission', 'pending', 1),
				('p2', 's1', 'permission', 'pending', 2),
				('q1', 's1', 'question', 'pending', 3),
				('q2', 's2', 'question', 'pending', 4),
				('resolved', 's2', 'permission', 'resolved', 5)`;

			const readQuery = yield* makeReadQueryEffect;
			const counts = [
				...(yield* readQuery.countPendingApprovalsBySession(scope)),
			].sort((a, b) =>
				`${a.session_id}:${a.type}`.localeCompare(`${b.session_id}:${b.type}`),
			);

			expect(counts).toEqual([
				{ session_id: "s1", type: "permission", pending_count: 2 },
				{ session_id: "s1", type: "question", pending_count: 1 },
				{ session_id: "s2", type: "question", pending_count: 1 },
			]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	// Guards the index, not the query: the SQL below is a copy, so this fails
	// only if idx_pending_approvals_pending is dropped from the migrations.
	// Without it this GROUP BY scans every resolved approval ever recorded.
	it.effect("uses the pending-approval index", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			const sql = yield* SqlClient.SqlClient;
			const plan = yield* sql<{ detail: string }>`
				EXPLAIN QUERY PLAN
				SELECT session_id, type, COUNT(*) AS pending_count
				FROM pending_approvals
				WHERE status = 'pending'
				GROUP BY session_id, type`;

			expect(
				plan.some((row) =>
					row.detail.includes("idx_pending_approvals_pending"),
				),
			).toBe(true);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

// Startup finds pending questions without scanning the store's tool output.
describe("startup restore reads", () => {
	const planOf = (query: string) =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			const sql = yield* SqlClient.SqlClient;
			return (yield* sql.unsafe<{ detail: string }>(
				`EXPLAIN QUERY PLAN ${query}`,
			)).map((row) => row.detail);
		});

	it.effect("finds open questions from their index, not every part", () =>
		Effect.gen(function* () {
			const plan = yield* planOf(pendingClaudeQuestionToolsQuery);
			expect(plan[0]).toBe(
				"SCAN mp USING INDEX idx_message_parts_open_questions",
			);
			expect(plan.join("\n")).not.toContain("idx_message_parts_message");
			// The index asks whether the call ended, as the query does.
			const sql = yield* SqlClient.SqlClient;
			const [index] = yield* sql<{ sql: string }>`
				SELECT sql FROM sqlite_master WHERE name = 'idx_message_parts_open_questions'`;
			expect(index?.sql).toContain("ended_at IS NULL");
			expect(index?.sql).not.toContain("status");
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("ReadQueryEffect.getLatestTurnModelExecution", () => {
	it.effect("returns undefined when no turn has resolved", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO turns
				(id, session_id, state, user_message_id, requested_at)
				VALUES ('t1', 's1', 'pending', 't1', 1)`;
			const readQuery = yield* makeReadQueryEffect;
			const execution = yield* readQuery.getLatestTurnModelExecution("s1");

			expect(execution).toBeUndefined();
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("returns one resolved turn", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO turns
				(id, session_id, state, user_message_id, requested_at,
				 requested_model, expected_model, actual_model)
				VALUES
				('t1', 's1', 'running', 't1', 1,
				 'sonnet', 'claude-sonnet-5[1m]', 'claude-sonnet-5[1m]')`;
			const readQuery = yield* makeReadQueryEffect;
			const execution = yield* readQuery.getLatestTurnModelExecution("s1");

			expect(execution).toEqual({
				effort: null,
				context_window: null,
				requested_model: "sonnet",
				expected_model: "claude-sonnet-5[1m]",
				actual_model: "claude-sonnet-5[1m]",
			});
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"keeps the latest resolved turn while a newer turn is unresolved",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("s1");
				const sql = yield* SqlClient.SqlClient;
				yield* sql`
				INSERT INTO turns
				(id, session_id, state, user_message_id, requested_at,
				 requested_model, expected_model, actual_model)
				VALUES
				('resolved', 's1', 'completed', 'resolved', 1,
				 'sonnet', 'claude-sonnet-5', 'claude-fable-4-0'),
				('unresolved', 's1', 'pending', 'unresolved', 2,
				 NULL, NULL, NULL)`;
				const readQuery = yield* makeReadQueryEffect;
				const execution = yield* readQuery.getLatestTurnModelExecution("s1");

				expect(execution).toEqual({
					effort: null,
					context_window: null,
					requested_model: "sonnet",
					expected_model: "claude-sonnet-5",
					actual_model: "claude-fable-4-0",
				});
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("replaces an older drift with a newer matching resolved turn", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO turns
				(id, session_id, state, user_message_id, requested_at,
				 requested_model, expected_model, actual_model)
				VALUES
				('drift', 's1', 'completed', 'drift', 1,
				 'sonnet', 'claude-sonnet-5', 'claude-fable-4-0'),
				('match', 's1', 'running', 'match', 2,
				 'opus', 'claude-opus-4-6', 'claude-opus-4-6')`;
			const readQuery = yield* makeReadQueryEffect;
			const execution = yield* readQuery.getLatestTurnModelExecution("s1");

			expect(execution).toEqual({
				effort: null,
				context_window: null,
				requested_model: "opus",
				expected_model: "claude-opus-4-6",
				actual_model: "claude-opus-4-6",
			});
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("isolates resolved turns by session", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			yield* seedSession("s2");
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO turns
				(id, session_id, state, user_message_id, requested_at,
				 requested_model, expected_model, actual_model)
				VALUES
				('s1-turn', 's1', 'running', 's1-turn', 1,
				 'sonnet', 'claude-sonnet-5', 'claude-sonnet-5'),
				('s2-turn', 's2', 'running', 's2-turn', 2,
				 'opus', 'claude-opus-4-6', 'claude-fable-4-0')`;
			const readQuery = yield* makeReadQueryEffect;
			const execution = yield* readQuery.getLatestTurnModelExecution("s1");

			expect(execution).toEqual({
				effort: null,
				context_window: null,
				requested_model: "sonnet",
				expected_model: "claude-sonnet-5",
				actual_model: "claude-sonnet-5",
			});
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("ReadQueryEffect.getSessionMessagesWithParts", () => {
	// Request settings must follow the exact input, even with native message ids,
	// later session changes, empty defaults, unresolved models and forked history.
	it.effect("keeps effort and context window on each admitted turn", () =>
		Effect.gen(function* () {
			const commit = yield* makeCommitAndSignal;
			const read = yield* ReadQueryEffectTag;
			const sql = yield* SqlClient.SqlClient;
			yield* commit([
				canonicalEvent("session.created", "settings", {
					sessionId: "settings",
					provider: "claude",
					title: "Settings",
				}),
			]);
			for (const [index, request] of [
				{ text: "First", variant: "high", contextWindow: "1m" },
				{ text: "Second", variant: "max", contextWindow: "200k" },
				{ text: "Defaults", variant: "", contextWindow: "" },
				{ text: "Unknown" },
			].entries()) {
				const inputId = `input-${index}`;
				const messageId = `native-${index}`;
				const options = {
					metadata: { runId: inputId },
					createdAt: 100 + index,
				};
				yield* commit([
					canonicalEvent(
						"input.admitted",
						"settings",
						{
							sessionId: "settings",
							inputId,
							delivery: "queue",
							request,
						},
						options,
					),
					canonicalEvent(
						"run.requested",
						"settings",
						{ runId: inputId, inputId },
						options,
					),
					canonicalEvent(
						"message.created",
						"settings",
						{
							sessionId: "settings",
							messageId,
							inputId,
							role: "user",
						},
						options,
					),
					canonicalEvent(
						"run.started",
						"settings",
						{
							inputId,
							requestedRunId: inputId,
							userMessageId: messageId,
						},
						options,
					),
				]);
				expect(
					(yield* read.getSessionMessagesWithParts("settings")).at(-1),
				).not.toHaveProperty("modelExecution");
				yield* commit([
					canonicalEvent(
						"turn.model_resolved",
						"settings",
						{
							actualModel: "claude-opus-5-5[1m]",
						},
						options,
					),
				]);
				const first = (yield* read.getSessionMessagesWithParts("settings"))[0];
				expect(first?.modelExecution).toEqual({
					actualModel: "claude-opus-5-5[1m]",
					effort: "high",
					contextWindow: "1m",
				});
			}
			yield* commit([
				canonicalEvent("session.variant_changed", "settings", {
					sessionId: "settings",
					variant: "low",
				}),
				canonicalEvent("session.context_window_changed", "settings", {
					sessionId: "settings",
					contextWindow: "other",
				}),
			]);
			expect(
				yield* sql`SELECT id, effort, context_window FROM turns ORDER BY requested_at`,
			).toEqual([
				{ id: "native-0", effort: "high", context_window: "1m" },
				{ id: "native-1", effort: "max", context_window: "200k" },
				{ id: "native-2", effort: null, context_window: null },
				{ id: "native-3", effort: null, context_window: null },
			]);
			const messages = yield* read.getSessionMessagesWithParts("settings");
			expect(messages.map(({ modelExecution }) => modelExecution)).toEqual([
				{
					actualModel: "claude-opus-5-5[1m]",
					effort: "high",
					contextWindow: "1m",
				},
				{
					actualModel: "claude-opus-5-5[1m]",
					effort: "max",
					contextWindow: "200k",
				},
				{ actualModel: "claude-opus-5-5[1m]" },
				{ actualModel: "claude-opus-5-5[1m]" },
			]);
			expect(
				messageRowsToHistory(messages, { pageSize: 50 }).messages[0]
					?.modelExecution,
			).toEqual(messages[0]?.modelExecution);
			yield* commit([
				canonicalEvent("session.created", "settings-fork", {
					sessionId: "settings-fork",
					provider: "claude",
					title: "Fork",
					forkedFrom: "settings",
					inheritsHistory: true,
					forkPointMessageId: "native-3",
					forkPointTimestamp: 103,
				}),
			]);
			expect(
				yield* sql`SELECT effort, context_window FROM turns WHERE session_id = 'settings-fork' ORDER BY requested_at`,
			).toEqual([
				{ effort: "high", context_window: "1m" },
				{ effort: "max", context_window: "200k" },
				{ effort: null, context_window: null },
				{ effort: null, context_window: null },
			]);
		}).pipe(
			Effect.provide(makePersistenceEffectLayer(":memory:", "test-project"), {
				local: true,
			}),
		),
	);

	it.effect("carries each turn's model execution on its messages", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO turns
				(id, session_id, state, user_message_id, requested_at,
				 requested_model, expected_model, actual_model)
				VALUES
				('drift-turn', 's1', 'completed', 'drift-user', 1,
				 'sonnet', 'claude-sonnet-5', 'claude-fable-4-0'),
				('historical-turn', 's1', 'completed', 'historical-user', 2,
				 NULL, NULL, NULL)`;
			yield* sql`
				INSERT INTO messages
				(id, session_id, turn_id, role, text, created_at, updated_at)
				VALUES
				('drift-user', 's1', 'drift-turn', 'user', 'First', 1, 1),
				('drift-assistant', 's1', 'drift-turn', 'assistant', 'Reply', 2, 2),
				('historical-user', 's1', 'historical-turn', 'user', 'Old', 3, 3)`;

			const readQuery = yield* makeReadQueryEffect;
			const messages = yield* readQuery.getSessionMessagesWithParts("s1");

			expect(messages[0]?.modelExecution).toEqual({
				requestedModel: "sonnet",
				expectedModel: "claude-sonnet-5",
				actualModel: "claude-fable-4-0",
			});
			expect(messages[1]?.modelExecution).toEqual(messages[0]?.modelExecution);
			expect(messages[2]).not.toHaveProperty("modelExecution");
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"orders messages by created_at, then id, and is empty for an unknown session",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("s1");
				const sql = yield* SqlClient.SqlClient;
				yield* sql`
				INSERT INTO messages
				(id, session_id, role, text, created_at, updated_at)
				VALUES
				('m-later', 's1', 'assistant', 'hi there', 2000, 2000),
				('m-b', 's1', 'user', 'hello', 1000, 1000),
				('m-a', 's1', 'user', 'hello', 1000, 1000)`;
				const readQuery = yield* makeReadQueryEffect;

				expect(
					(yield* readQuery.getSessionMessagesWithParts("s1")).map(
						(row) => row.id,
					),
				).toEqual(["m-a", "m-b", "m-later"]);
				expect(
					yield* readQuery.getSessionMessagesWithParts("nonexistent"),
				).toEqual([]);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

describe("ReadQueryEffect.readSessionTranscriptPage", () => {
	it.effect("pages across messages with the same timestamp without gaps", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO messages
				(id, session_id, role, text, created_at, updated_at)
				VALUES
				('m-a', 's1', 'user', 'a', 1, 1),
				('m-b', 's1', 'user', 'b', 2, 2),
				('m-c', 's1', 'user', 'c', 2, 2),
				('m-d', 's1', 'user', 'd', 2, 2),
				('m-e', 's1', 'user', 'e', 3, 3)`;
			const readQuery = yield* makeReadQueryEffect;
			const first = yield* readQuery.readSessionTranscriptPage("s1", {
				limit: 2,
			});
			const firstCursor = first.messages[0];
			if (!firstCursor) throw new Error("expected newest page");
			const second = yield* readQuery.readSessionTranscriptPage("s1", {
				before: firstCursor.id,
				limit: 2,
			});
			expect(first.messages.map((message) => message.id)).toEqual([
				"m-d",
				"m-e",
			]);
			expect(first.hasMore).toBe(true);
			expect(second.messages.map((message) => message.id)).toEqual([
				"m-b",
				"m-c",
			]);
			expect(second.hasMore).toBe(true);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("ends at the first message with its parts and turn model", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO turns
				(id, session_id, state, user_message_id, requested_at,
				 requested_model, expected_model, actual_model)
				VALUES ('turn-1', 's1', 'completed', 'm-a', 1,
				 'sonnet', 'claude-sonnet-5', 'claude-sonnet-5')`;
			yield* sql`
				INSERT INTO messages
				(id, session_id, turn_id, role, text, created_at, updated_at)
				VALUES
				('m-a', 's1', 'turn-1', 'user', 'a', 1, 1),
				('m-b', 's1', NULL, 'assistant', 'b', 2, 2)`;
			yield* sql`
				INSERT INTO message_parts
				(id, message_id, type, text, sort_order, created_at, updated_at)
				VALUES ('part-a', 'm-a', 'text', 'part text', 0, 1, 1)`;
			yield* sql`UPDATE read_model_counter SET value = 7 WHERE id = 1`;
			const readQuery = yield* makeReadQueryEffect;
			const newest = yield* readQuery.readSessionTranscriptPage("s1", {
				limit: 1,
			});
			const newestCursor = newest.messages.at(-1);
			if (!newestCursor) throw new Error("expected newest message");
			const oldest = yield* readQuery.readSessionTranscriptPage("s1", {
				before: newestCursor.id,
				limit: 1,
			});
			expect(newest.messages.map((message) => message.id)).toEqual([
				"m-a",
				"m-b",
			]);
			expect(newest.hasMore).toBe(false);
			expect(oldest.hasMore).toBe(false);
			expect(oldest.version).toBe(7);
			expect(oldest.messages).toMatchObject([
				{
					id: "m-a",
					parts: [{ id: "part-a", text: "part text" }],
					modelExecution: {
						requestedModel: "sonnet",
						expectedModel: "claude-sonnet-5",
						actualModel: "claude-sonnet-5",
					},
				},
			]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("rejects a cursor absent from this session", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			yield* seedSession("s2");
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO messages
				(id, session_id, role, text, created_at, updated_at)
				VALUES ('other-message', 's2', 'user', 'other', 1, 1)`;
			const readQuery = yield* makeReadQueryEffect;
			for (const before of ["missing", "other-message"]) {
				const result = yield* Effect.result(
					readQuery.readSessionTranscriptPage("s1", { before, limit: 50 }),
				);
				expect(result).toMatchObject({
					_tag: "Failure",
					failure: {
						_tag: "TranscriptPageCursorNotFoundError",
						sessionId: "s1",
						before,
					},
				});
			}
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("keeps older pages stable when newer messages arrive", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("s1");
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				INSERT INTO messages
				(id, session_id, role, text, created_at, updated_at)
				VALUES
				('m-a', 's1', 'user', 'a', 1, 1),
				('m-b', 's1', 'user', 'b', 2, 2),
				('m-c', 's1', 'user', 'c', 2, 2),
				('m-d', 's1', 'user', 'd', 2, 2),
				('m-e', 's1', 'user', 'e', 3, 3)`;
			const readQuery = yield* makeReadQueryEffect;
			const first = yield* readQuery.readSessionTranscriptPage("s1", {
				limit: 2,
			});
			const firstCursor = first.messages[0];
			if (!firstCursor) throw new Error("expected newest page");
			yield* sql`
				INSERT INTO messages
				(id, session_id, role, text, created_at, updated_at)
				VALUES
				('m-f', 's1', 'user', 'newer', 4, 4),
				('m-z', 's1', 'user', 'same timestamp, larger id', 2, 2)`;
			const second = yield* readQuery.readSessionTranscriptPage("s1", {
				before: firstCursor.id,
				limit: 2,
			});
			const secondCursor = second.messages[0];
			if (!secondCursor) throw new Error("expected second page");
			const third = yield* readQuery.readSessionTranscriptPage("s1", {
				before: secondCursor.id,
				limit: 2,
			});
			expect(
				[...third.messages, ...second.messages, ...first.messages].map(
					(message) => message.id,
				),
			).toEqual(["m-a", "m-b", "m-c", "m-d", "m-e"]);
			expect([first.hasMore, second.hasMore, third.hasMore]).toEqual([
				true,
				true,
				false,
			]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"anchors the first page at the running prompt, not one queued behind it",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("s1");
				const sql = yield* SqlClient.SqlClient;
				// A crash left 'stale' running before 'done' settled; it never wins.
				yield* sql`
					INSERT INTO turns (id, session_id, state, user_message_id, requested_at)
					VALUES
					('stale', 's1', 'running', 'stale', 1),
					('done', 's1', 'completed', 'done', 2),
					('a', 's1', 'running', 'a', 3),
					('b', 's1', 'pending', 'b', 6)`;
				yield* sql`
					INSERT INTO messages
					(id, session_id, role, text, created_at, updated_at)
					VALUES
					('stale', 's1', 'user', 'stale', 1, 1),
					('done', 's1', 'user', 'done', 2, 2),
					('a', 's1', 'user', 'a', 3, 3),
					('a-reply-1', 's1', 'assistant', 'a1', 4, 4),
					('a-reply-2', 's1', 'assistant', 'a2', 5, 5),
					('b', 's1', 'user', 'b', 6, 6)`;
				const readQuery = yield* makeReadQueryEffect;
				const first = yield* readQuery.readSessionTranscriptPage("s1", {
					limit: 1,
				});
				expect(first.messages.map((message) => message.id)).toEqual([
					"a",
					"a-reply-1",
					"a-reply-2",
					"b",
				]);
				expect(first.hasMore).toBe(true);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"starts a steer's clock when it was sent, not when the turn it joined ends",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				yield* seedSession("s1");
				const sql = yield* SqlClient.SqlClient;
				// The steer joins the running turn, so both settle together.
				yield* sql`
					INSERT INTO turns (id, session_id, state, user_message_id, requested_at, completed_at)
					VALUES
					('first', 's1', 'completed', 'first', 1000, 9000),
					('steer', 's1', 'completed', 'steer', 2000, 9000),
					('queued', 's1', 'completed', 'queued', 3000, 12000)`;
				yield* sql`
					INSERT INTO messages
					(id, session_id, role, text, created_at, updated_at, steered)
					VALUES
					('first', 's1', 'user', 'first', 1000, 1000, 0),
					('steer', 's1', 'user', 'steer', 2000, 2000, 1),
					('queued', 's1', 'user', 'queued', 3000, 3000, 0)`;
				const readQuery = yield* makeReadQueryEffect;
				const page = yield* readQuery.readSessionTranscriptPage("s1", {
					limit: 10,
				});
				expect(
					page.messages.map((message) => [
						message.id,
						message.turnTiming?.startedAt,
					]),
				).toEqual([
					["first", 1000],
					["steer", 2000],
					// A queued prompt still waits for the turn ahead of it.
					["queued", 9000],
				]);
			}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

// The session list reads (ni8.5 T-1)
// These two reads are the only producers of the single session type, so the
// `sessions` projection reaches the wire and the browser already shaped for
// them. Nothing downstream holds a row, which is why the bridge could go.

describe("ReadQueryEffect session list reads", () => {
	const seedForkedSession = Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`
			INSERT INTO sessions
			(id, provider, title, status, parent_id, fork_point_event,
			 created_at, updated_at)
			VALUES ('child', 'claude', 'Forked', 'busy', 'root', 'msg_9', 5, 9)`;
	});

	it.effect("reads sessions in the wire shape, not the row shape", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("root");
			yield* seedForkedSession;
			yield* projectSidebar();
			const readQuery = yield* makeReadQueryEffect;

			// One row per top-level session, carrying its family's roll-up. The busy child's
			// status is not activity: only SessionActivity says working (82tn.32.30).
			expect(
				(yield* readQuery.readSessionList(scope)).rows.map(({ item }) => item),
			).toEqual([
				{
					id: "root",
					limitRecovery: null,
					resumes: [],
					title: "Test",
					status: "idle",
					createdAt: 1,
					updatedAt: 1,
					messageCount: 0,
					attention: "idle",
				},
			]);
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect(
		"derives approval counts and unread attention onto the session row",
		() =>
			Effect.gen(function* () {
				yield* makeEffectSqlMigrator();
				const sql = yield* SqlClient.SqlClient;
				// `noisy` has been seen up to its last turn end; `quiet` never has.
				yield* sql`
				INSERT INTO sessions
				(id, provider, title, status, created_at, updated_at,
				 last_turn_end_version, seen_version)
				VALUES
				('noisy', 'claude', 'Noisy', 'idle', 1, 9, 4, 4),
				('quiet', 'claude', 'Quiet', 'idle', 1, 9, 4, NULL)`;
				yield* sql`
				INSERT INTO pending_approvals
				(id, session_id, type, status, created_at)
				VALUES
				('q1', 'noisy', 'question', 'pending', 1),
				('q2', 'noisy', 'question', 'pending', 2),
				('p1', 'noisy', 'permission', 'pending', 3),
				('q3', 'noisy', 'question', 'resolved', 4)`;
				yield* projectSidebar();
				const readQuery = yield* makeReadQueryEffect;

				// Counts come off the same rows the approval projector writes — the
				// server decides what a badge means, once, and the browser is told.
				expect(
					(yield* readQuery.readSessionList(scope)).rows.find(
						({ item }) => item.id === "noisy",
					)?.item,
				).toEqual({
					id: "noisy",
					limitRecovery: null,
					resumes: [],
					title: "Noisy",
					status: "idle",
					createdAt: 1,
					updatedAt: 9,
					messageCount: 0,
					pendingQuestionCount: 2,
					pendingPermissionCount: 1,
					lastTurnEndVersion: 4,
					attention: "needs-approval",
				});
				// Never seen, and a turn has ended: something is unread.
				expect(
					(yield* readQuery.readSessionList(scope)).rows.find(
						({ item }) => item.id === "quiet",
					)?.item,
				).toEqual({
					id: "quiet",
					limitRecovery: null,
					resumes: [],
					title: "Quiet",
					status: "idle",
					createdAt: 1,
					updatedAt: 9,
					messageCount: 0,
					unread: true,
					lastTurnEndVersion: 4,
					attention: "done-unread",
				});
			}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("a session with no turn end has no unread attention", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("fresh");
			yield* projectSidebar();
			const readQuery = yield* makeReadQueryEffect;

			const entry = (yield* readQuery.readSessionList(scope)).rows.find(
				({ item }) => item.id === "fresh",
			)?.item;
			expect(entry?.unread).toBeUndefined();
			expect(entry?.attention).toBe("idle");
		}).pipe(Effect.provide(testLayer, { local: true })),
	);

	it.effect("serves the base read and the catch-up from one query", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("root");
			yield* seedSession("other");
			yield* seedForkedSession;
			yield* projectSidebar();
			const sql = yield* SqlClient.SqlClient;
			// What a commit leaves behind: the counter moved, and the family row
			// that commit visibly changed carries the number it moved to.
			yield* sql`UPDATE read_model_counter SET value = 7 WHERE id = 1`;
			yield* sql`UPDATE sessions SET title = 'Renamed', version = 7 WHERE id = 'root'`;
			yield* refreshSidebar(["child"], 7);
			const readQuery = yield* makeReadQueryEffect;

			const base = yield* readQuery.readSessionList(scope);
			expect(base.version).toBe(7);
			expect(base.rows.map(({ item }) => item.id)).toEqual(["root", "other"]);
			// Each row carries the version it moved at, not the counter, so a
			// replayed row keeps the identity it was first delivered under.
			expect(base.rows.map(({ version }) => version)).toEqual([7, 0]);

			// The live window is the same query bounded at both ends: the row that
			// moved comes back identical to the base's, the one that did not is
			// absent.
			const moved = yield* readQuery.readSessionList(scope, { after: 6 });
			// Tombstones are kept from the migration on, so every cursor is covered.
			expect(moved).toEqual({
				rows: [base.rows[0]],
				version: 7,
				removed: [],
				removedSince: 0,
			});

			// A subscriber current through the counter is caught up.
			expect(
				(yield* readQuery.readSessionList(scope, { after: 7 })).rows,
			).toEqual([]);

			// `through` is the half that keeps a slow read honest: bounded below
			// the commit that moved "root", it reports nothing even though the
			// counter it returns is already past it.
			const bounded = yield* readQuery.readSessionList(scope, {
				after: 6,
				through: 6,
			});
			expect(bounded).toEqual({
				rows: [],
				version: 7,
				removed: [],
				removedSince: 0,
			});
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
	it.effect("carries the same shape into the snapshot and the re-query", () =>
		Effect.gen(function* () {
			yield* makeEffectSqlMigrator();
			yield* seedSession("root");
			yield* seedForkedSession;
			yield* projectSidebar();
			const readQuery = yield* makeReadQueryEffect;
			const snapshot = yield* readQuery.readSessionList(scope);
			const queried = yield* readQuery.readSessionList(scope, { after: -1 });
			expect(queried.rows).toEqual(snapshot.rows);
			expect(
				queried.rows.find(({ item }) => item.id === "gone"),
			).toBeUndefined();
		}).pipe(Effect.provide(testLayer, { local: true })),
	);
});

// A cancelled Resume must keep Held Messages paused. A recorded Resume lifts
// an earlier Stop or failed handoff, while a later Stop still wins.
describe("ReadQueryEffect.readInboxState", () => {
	for (const rateLimitType of ["five_hour", "usage"] as const) {
		it.effect(
			`unpauses a dismissed ${rateLimitType} cut-off until a new Resume is scheduled`,
			() =>
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					const read = yield* ReadQueryEffectTag;
					yield* commit([
						canonicalEvent("session.created", "dismissed", {
							sessionId: "dismissed",
							title: "Dismissed",
							provider: "claude",
						}),
						canonicalEvent("session.usage_limited", "dismissed", {
							instanceId: "claude",
							rateLimitType,
							cutOffMessageId: "cut-off",
							resetsAt: 10,
						}),
						canonicalEvent("input.admitted", "dismissed", {
							sessionId: "dismissed",
							inputId: "held-input",
							delivery: "queue",
							request: { text: "wait" },
						}),
						canonicalEvent("session.resume_scheduled", "dismissed", {
							instanceId: "claude",
							at: 10,
							by: "user",
						}),
					]);
					expect(yield* read.readInboxState("dismissed")).toMatchObject({
						paused: true,
					});
					yield* commit([
						canonicalEvent("session.cut_off_dismissed", "dismissed", {
							cutOffMessageId: "cut-off",
						}),
						canonicalEvent("session.resume_cancelled", "dismissed", {}),
					]);
					expect(yield* read.readInboxState("dismissed")).toMatchObject({
						paused: false,
					});
					yield* commit([
						canonicalEvent("session.resume_scheduled", "dismissed", {
							instanceId: "claude",
							at: 20,
							by: "user",
						}),
						canonicalEvent("session.resume_cancelled", "dismissed", {}),
					]);
					expect(yield* read.readInboxState("dismissed")).toMatchObject({
						paused: true,
					});
				}).pipe(
					Effect.provide(
						makePersistenceEffectLayer(":memory:", "test-project"),
					),
				),
		);
	}

	it.effect(
		"keeps a held-only queue paused after cancellation until a Resume",
		() =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				const read = yield* ReadQueryEffectTag;
				yield* commit([
					canonicalEvent("session.created", "held", {
						sessionId: "held",
						title: "Held",
						provider: "claude",
					}),
					canonicalEvent("input.admitted", "held", {
						sessionId: "held",
						inputId: "held-input",
						delivery: "queue",
						request: { text: "wait" },
					}),
					canonicalEvent("session.resume_scheduled", "held", {
						instanceId: "claude",
						at: 10,
						by: "user",
					}),
				]);
				expect(yield* read.readInboxState("held")).toMatchObject({
					paused: true,
				});
				yield* commit([canonicalEvent("session.resume_cancelled", "held", {})]);
				expect(yield* read.readInboxState("held")).toMatchObject({
					paused: true,
				});
				yield* commit([
					canonicalEvent("session.resumed", "held", {
						instanceId: "claude",
						reason: "user",
					}),
				]);
				expect(yield* read.readInboxState("held")).toMatchObject({
					paused: false,
				});
			}).pipe(
				Effect.provide(makePersistenceEffectLayer(":memory:", "test-project")),
			),
	);

	for (const resume of ["canonical", "legacy"] as const) {
		it.effect(
			`${resume} Resume lifts an earlier Stop but preserves a later Stop`,
			() =>
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					const read = yield* ReadQueryEffectTag;
					yield* commit([
						canonicalEvent(
							"session.created",
							"stopped",
							{
								sessionId: "stopped",
								title: "Stopped",
								provider: "claude",
							},
							{ createdAt: 1 },
						),
						canonicalEvent(
							"message.created",
							"stopped",
							{
								sessionId: "stopped",
								messageId: "user",
								role: "user",
							},
							{ createdAt: 2 },
						),
						canonicalEvent(
							"message.created",
							"stopped",
							{
								sessionId: "stopped",
								messageId: "reply",
								parentID: "user",
								role: "assistant",
							},
							{ createdAt: 3 },
						),
						canonicalEvent(
							"run.requested",
							"stopped",
							{ runId: "earlier-run", inputId: "earlier-input" },
							{ createdAt: 4 },
						),
						canonicalEvent(
							"turn.interrupted",
							"stopped",
							{ messageId: "reply" },
							{
								provider: "claude",
								metadata: { runId: "earlier-run" },
								createdAt: 5,
							},
						),
						canonicalEvent(
							"input.admitted",
							"stopped",
							{
								sessionId: "stopped",
								inputId: "held-input",
								delivery: "queue",
								request: { text: "wait" },
							},
							{ createdAt: 6 },
						),
						canonicalEvent(
							"session.resume_scheduled",
							"stopped",
							{ instanceId: "claude", at: 10, by: "user" },
							{ createdAt: 7 },
						),
					]);
					expect(yield* read.readInboxState("stopped")).toMatchObject({
						paused: true,
					});
					yield* commit([
						resume === "canonical"
							? canonicalEvent(
									"session.resumed",
									"stopped",
									{ instanceId: "claude", reason: "reset" },
									{ createdAt: 8 },
								)
							: canonicalEvent(
									"session.resume_cancelled",
									"stopped",
									{},
									{ createdAt: 8, metadata: { source: "inbox-reset" } },
								),
					]);
					expect(yield* read.readInboxState("stopped")).toMatchObject({
						paused: false,
					});
					yield* commit([
						canonicalEvent(
							"run.requested",
							"stopped",
							{ runId: "later-run", inputId: "later-input" },
							{ createdAt: 9 },
						),
						canonicalEvent(
							"turn.interrupted",
							"stopped",
							{ messageId: "reply" },
							{
								provider: "claude",
								metadata: { runId: "later-run" },
								createdAt: 10,
							},
						),
					]);
					expect(yield* read.readInboxState("stopped")).toMatchObject({
						paused: true,
					});
				}).pipe(
					Effect.provide(
						makePersistenceEffectLayer(":memory:", "test-project"),
					),
				),
		);

		it.effect(`${resume} Resume lifts a failed handoff pause`, () =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				const read = yield* ReadQueryEffectTag;
				const store = yield* EventStoreEffectTag;
				yield* commit([
					canonicalEvent("session.created", "failed", {
						sessionId: "failed",
						title: "Failed",
						provider: "claude",
					}),
					canonicalEvent("input.admitted", "failed", {
						sessionId: "failed",
						inputId: "input",
						delivery: "queue",
						request: { text: "wait" },
					}),
					canonicalEvent("input.sent", "failed", {
						sessionId: "failed",
						inputId: "input",
						steer: true,
					}),
				]);
				const sent = (yield* store.readAllBySession("failed")).find(
					(event) => event.type === "input.sent",
				);
				if (!sent) throw new Error("expected sent input");
				yield* commit([
					canonicalEvent("input.requeued", "failed", {
						sessionId: "failed",
						inputId: "input",
						sentSequence: sent.sequence,
						reason: "failed",
					}),
				]);
				expect(yield* read.readInboxState("failed")).toMatchObject({
					paused: true,
				});
				yield* commit([
					resume === "canonical"
						? canonicalEvent("session.resumed", "failed", {
								instanceId: "claude",
								reason: "user",
							})
						: canonicalEvent(
								"session.resume_cancelled",
								"failed",
								{},
								{ metadata: { source: "inbox-reset" } },
							),
				]);
				expect(yield* read.readInboxState("failed")).toMatchObject({
					paused: false,
				});
			}).pipe(
				Effect.provide(makePersistenceEffectLayer(":memory:", "test-project")),
			),
		);
	}
});
