// The sidebar read model (conduit-test-y7eo.2), on real SQLite, checked against
// today's full computation: `listSessionInfos({ roots: true })`, which walks
// every family from scratch on each call. The sidebar table must give the
// same rows while recomputing only the families a commit touched, and must
// move a row's version only when what the sidebar shows has changed.
//
// Failure modes, written before the code:
// F1 missed wake: an overlay changes what a reader would show but no advance wakes it
// F2 dishonest tag: "sidebar" is tagged when no sidebar row moved, or a row moved untagged
// F3 recency: an overlay moves recency
// F5 split removal: classification uses a stale registered set, or publication precedes the new copy
// F6 failed write: it publishes anything, changes the registered copy, or changes the shell feed
// F8 registration changes session versions, or takes a read-model version without any affected ids
// F9 dishonest sessions tag: an event commit tags unchanged session rows, or a move or removal is untagged
//  1. A child moves between parents: both the old and the new family change,
//     and a root that gains a parent leaves the sidebar.
//  2. A family member is deleted (the root's roll-up drops it), or the root
//     itself is deleted (the row goes with it).
//  3. Side threads are hidden: their activity rolls into the side thread, not
//     the root, but their pending prompts still reach the root.
//  4. A question or permission is answered and the pending count goes stale,
//     because only session stamps refresh the row. The approval projector
//     must refresh it in the same transaction.
//  5. Unread is set or cleared on a Fork through the seen writer,
//     which stamps rows without an event.
//  6. Projections are replayed or rebuilt after a restart and the table is
//     not rebuilt with them.
//  7. A family whose only change is deep in a descendant keeps its old version
//     and a subscriber never re-reads it.
//  8. A streamed chunk moves the version (every device resends and reorders),
//     or a status change or turn boundary does not.
//  9. Backfill on an existing store is wrong, or slow: it reads families one
//     at a time, or does more than write one row per root (10k sessions).
// 10. A family re-created after removal does not come back.
// 11. Background work is stored (it is in-memory liveness), or announcing it
//     does not move the row so no device re-reads it.
// 12. A delta read costs more than 5 ms on the 10k-session fixture.
// 13. Last-activity time moves without a visible change (reorders the sidebar
//     on a chunk), or does not follow the root when the row does change.
// 14. An orphan (its parent is missing) or a parent cycle loops the upkeep, is
//     shown in some family, or gets a root the migration's backfill would not
//     give it. Neither reaches a top-level session, so neither has a root.
// 15. Upkeep runs once per event, so a commit costs events x family size
//     inside the write transaction.
//
// Resuming through tombstones (conduit-test-y7eo.3): a device that held the
// sidebar at any earlier version, and applies the ranged read past it (removes,
// then rows), must hold the sidebar as it is now. Failure modes:
// 16. A deleted root leaves no tombstone, because its session's delete took the
//     row first, so a device resumed past it keeps showing it.
// 17. A root that gains a parent, or is orphaned or caught in a cycle, leaves
//     no tombstone, so a resumed device keeps it at the top level.
// 18. A family re-created over its tombstone does not come back on resume, or
//     comes back removed, or its old tombstone resurfaces after it.
// 19. A family that changes but stays shown writes a tombstone, or a tombstone
//     is decoded as a row and breaks the upkeep or the read.
// 20. A base read returns tombstones (absence is the removal there), or a
//     tombstone is reported in a range it did not move in.
// 21. A rebuild after a restart forgets tombstones a device has not yet seen.
//
// Deleted, or only gone from the top level (review of conduit-test-y7eo.3):
// 22. A tombstone does not say whether its session was deleted, so a client
//     leaves a fork it is viewing when the fork gains its parent, or stays on
//     a session another device deleted.
// 23. A deleted child leaves no tombstone (it never had a row), so a device
//     away while it was deleted is never told.
// 24. A session deleted and then re-created still reads as deleted, so a
//     device resuming from before both leaves a session that exists.
// 25. A resume from before tombstones were kept (a store upgraded under the
//     device) or from past the store's version (a store reset or restored) is
//     caught up rather than rebased, and keeps rows that are gone.
// 26. The model re-creates a session whose stored parent is missing, or
//     mistakes which parent the upsert keeps (a Side Thread re-created as a
//     legacy Fork keeps its own): the upsert re-checks the dangling parent and
//     the foreign key fails (conduit-test-yeby, seed 1186852895).
// 27. A rebuild deletes a session the store kept (an orphan write is no
//     event, so the replay takes it with its old parent) and no device is
//     told, or the oracle judges deletion by the model, which still has it.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, ManagedRuntime, Ref, Stream, Tracer } from "effect";
import { SqlClient } from "effect/sql";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReadModelAdvance } from "../../../src/lib/contracts/read-model-advance.js";
import type { SessionScope } from "../../../src/lib/contracts/session-scope.js";
import type {
	CanonicalEvent,
	EventPayloadMap,
	LiveEventType,
} from "../../../src/lib/contracts/stored-event.js";
import type { SessionBackground } from "../../../src/lib/domain/daemon/Services/session-activity.js";
import {
	markSeen,
	markUnread,
} from "../../../src/lib/domain/project-services/Services/session-attention.js";
import { SessionEventBusTag } from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import {
	makeCommitAndSignal,
	makeUnboundCommitAndSignal,
} from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	EventStoreEffectTag,
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { makeEffectSqlMigrator } from "../../../src/lib/persistence/effect/migrations.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { SessionRollupProjects } from "../../../src/lib/persistence/effect/session-rollup-projects.js";
import { rerootSession } from "../../../src/lib/persistence/effect/sidebar-projection.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import type { ActivityOf } from "../../../src/lib/session/session-activity-view.js";
import type { SessionInfo } from "../../../src/lib/shared-types.js";
import { seedSessionLoadFixture } from "../../fixtures/session-load.js";
import { activityFrom } from "../../helpers/ledger-tasks.js";

const openStore = (filename: string, projects?: Ref.Ref<readonly string[]>) =>
	ManagedRuntime.make(
		makePersistenceEffectLayer(filename, "test-project").pipe(
			Layer.provideMerge(Layer.succeed(SessionRollupProjects)(projects)),
		),
	);
type Store = ReturnType<typeof openStore>;

/** Records the text of every SQL statement run under it. */
const recordQueries = (queries: string[]): Tracer.Tracer =>
	Tracer.make({
		span: ({ name, parent, annotations, links, startTime, kind }) => ({
			_tag: "Span",
			name,
			spanId: "query",
			traceId: "query",
			parent,
			annotations,
			status: { _tag: "Started", startTime },
			attributes: new Map(),
			links,
			sampled: true,
			kind,
			end: () => {},
			attribute: (key, value) => {
				if (key === "db.query.text" && typeof value === "string")
					queries.push(value);
			},
			event: () => {},
			addLinks: () => {},
		}),
	});

/** A read of whole families, one row per member. */
const FAMILY_READ = /FROM sessions\s+WHERE root_id IN/;

type Command =
	| {
			readonly kind: "create";
			readonly id: string;
			readonly parent?: string | undefined;
			readonly side: boolean;
			readonly fork: boolean;
			readonly projectId?: string;
	  }
	| { readonly kind: "reparent"; readonly id: string; readonly parent: string }
	/** Re-parent under a session that does not exist. */
	| { readonly kind: "orphan"; readonly id: string; readonly parent: string }
	| { readonly kind: "delete"; readonly id: string }
	| {
			readonly kind: "status";
			readonly id: string;
			readonly status: "idle" | "busy" | "retry" | "error";
	  }
	| { readonly kind: "chunk"; readonly id: string }
	| { readonly kind: "turn"; readonly id: string; readonly error: boolean }
	| { readonly kind: "ask"; readonly id: string; readonly question: boolean }
	| { readonly kind: "answer"; readonly pick: number }
	| { readonly kind: "seen"; readonly id: string }
	| { readonly kind: "unread"; readonly id: string }
	| { readonly kind: "rename"; readonly id: string }
	| { readonly kind: "stamp"; readonly ids: readonly string[] }
	| { readonly kind: "failed-write"; readonly id: string }
	| {
			readonly kind: "registration" | "failed-registration";
			readonly projects: readonly string[];
	  }
	| {
			readonly kind: "background";
			readonly id: string;
			readonly work?: SessionBackground["work"] | undefined;
	  };

// Commands that change rows only through what the sidebar shows, so an
// unchanged item must keep its version. Lineage, background and status
// commands can also move a row for what it holds but does not show (its
// members): a Run starting or ending reaches the sidebar through the same
// announcement as background work.
const QUIET = new Set<Command["kind"]>([
	"chunk",
	"turn",
	"ask",
	"answer",
	"seen",
	"unread",
	"rename",
]);

type Item = Omit<SessionInfo, "updatedAt" | "projectSlug" | "accountId">;
interface Shown {
	readonly item: Item;
	/** The item without background work, which can hide a stored change. */
	readonly stored: string;
	readonly updatedAt: SessionInfo["updatedAt"];
	readonly version: number;
}

const visible = ({
	updatedAt: _,
	...item
}: Omit<SessionInfo, "projectSlug" | "accountId">): Item => item;
const byId = (items: readonly Item[]) =>
	[...items].sort((a, b) => a.id.localeCompare(b.id));

/**
 * Drive one store through commands, checking the sidebar against the full
 * computation after each one. Returns what the sidebar showed last.
 */
const scenario = (store: Store) => {
	const advances: ReadModelAdvance[] = [];
	let registered: readonly string[] = ["test-project", "other-project"];
	// Reads require a nonempty scope; this project never owns a model session.
	const readScope = (): SessionScope => ({
		projectIds: [
			registered[0] ?? "no-registered-project",
			...registered.slice(1),
		],
	});
	const owners = new Map<string, string>();
	let publishedVersion = 0;
	let overlaid = false;
	let eventCommit = false;
	// This persistence-only layer has no live bus. Record the seam's publications.
	const bus = (sql: SqlClient.SqlClient) => ({
		publish: () => Effect.void,
		publishAdvance: (advance: ReadModelAdvance) =>
			Effect.gen(function* () {
				const projects = yield* SessionRollupProjects;
				const copy = projects ? yield* Ref.get(projects) : undefined;
				expect(copy, "F5 registered copy is current at publication").toEqual(
					registered,
				);
				const moved = yield* sql`SELECT 1 FROM session_sidebar
					WHERE version > ${publishedVersion} AND version <= ${advance.version} LIMIT 1`;
				expect(
					advance.collections.includes("sidebar"),
					"F2 honest sidebar tag",
				).toBe(moved.length > 0);
				const rows = yield* sql<{
					id: string;
					project_id: string;
				}>`SELECT id, project_id FROM sessions`;
				const live = new Set(
					rows
						.filter(({ project_id }) => copy?.includes(project_id))
						.map(({ id }) => id),
				);
				for (const id of advance.sessionIds)
					expect(live.has(id), `F5 live ${id}`).toBe(true);
				for (const id of advance.removedSessionIds)
					expect(live.has(id), `F5 removed ${id}`).toBe(false);
				expect(
					advance.sessionIds.some((id) =>
						advance.removedSessionIds.includes(id),
					),
					"F5 disjoint ids",
				).toBe(false);
				const movedSessions = yield* sql`SELECT 1 FROM sessions
					WHERE version > ${publishedVersion} AND version <= ${advance.version} LIMIT 1`;
				const sessionsChanged =
					movedSessions.length > 0 || advance.removedSessionIds.length > 0;
				if (sessionsChanged || eventCommit)
					expect(
						advance.collections.includes("sessions"),
						"F9 honest sessions tag",
					).toBe(sessionsChanged);
				if (advance.removedSessionIds.length > 0)
					expect(advance.collections).toContain("approvals");
				publishedVersion = advance.version;
				advances.push(advance);
			}).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie),
		subscribe: () => Effect.succeed(Stream.empty),
		subscribeAdvances: () => Effect.succeed(Stream.empty),
	});
	let clock = Date.UTC(2026, 0, 1);
	let messages = 0;
	let approvals = 0;
	const parents = new Map<string, string | undefined>();
	const sideThreads = new Set<string>();
	const forkSources = new Map<string, string>();
	const lastMessage = new Map<string, string>();
	const pending: { id: string; sessionId: string; question: boolean }[] = [];
	const background = new Map<string, SessionBackground>();
	const backgroundOf = (id: string) => background.get(id);
	/** Sessions with an active Run, as the ledger would hand them to SessionActivity. */
	const running = new Set<string>();
	const activityOf: ActivityOf = (id, prompts) => {
		const work = background.get(id)?.work;
		return activityFrom({
			running: [...running],
			...(work
				? { background: { [id]: work === "working" ? "work" : work } }
				: {}),
		})(id, prompts);
	};
	let shown = new Map<string, Shown>();
	let readVersion = -1;
	/** What a device held after each check, to resume from. */
	let devices: {
		readonly version: number;
		readonly items: Map<string, Item>;
		/** Every session that existed, children included. */
		readonly sessions: ReadonlySet<string>;
		readonly owners: ReadonlyMap<string, string>;
	}[] = [];

	const event = <T extends LiveEventType>(
		type: T,
		sessionId: string,
		data: EventPayloadMap[T],
	): CanonicalEvent =>
		canonicalEvent(type, sessionId, data, {
			provider: "claude",
			createdAt: (clock += 1000),
		});

	const commit = (events: readonly CanonicalEvent[]) =>
		Effect.gen(function* () {
			const commitAndSignal = yield* makeUnboundCommitAndSignal;
			const first = events[0];
			eventCommit = true;
			yield* commitAndSignal(
				events,
				first?.type === "session.created"
					? { projectId: owners.get(first.sessionId) ?? "test-project" }
					: {},
			).pipe(Effect.ensuring(Effect.sync(() => (eventCommit = false))));
		});

	// No event can name a missing parent while foreign keys are on, and the
	// fork-lineage import skips one. This writes one anyway, with them off, so
	// a store that holds an orphan is proven not to loop or show it.
	// Detach the old fork link too: deleting it would SET NULL on this row,
	// rechecking the deliberately invalid parent foreign key.
	const orphan = (id: string, parent: string) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const commitAndSignal = yield* makeCommitAndSignal;
			yield* sql`PRAGMA foreign_keys = OFF`;
			yield* commitAndSignal
				.write((_project, stamp) =>
					stamp((version) =>
						Effect.gen(function* () {
							yield* sql`UPDATE sessions SET parent_id = ${parent}, forked_from = NULL, version = ${version} WHERE id = ${id}`;
							return yield* rerootSession(id, version);
						}),
					),
				)
				.pipe(Effect.ensuring(Effect.orDie(sql`PRAGMA foreign_keys = ON`)));
		});

	const overlay = (id: string) =>
		Effect.gen(function* () {
			overlaid = true;
			const query = yield* ReadQueryEffectTag;
			const scope = readScope();
			const options = { backgroundOf, activityOf };
			const before = yield* query.readSessionList(scope, options);
			const start = advances.length;
			const commit = yield* makeUnboundCommitAndSignal;
			yield* commit.write((_project, _stamp, overlay) => overlay([id]));
			const after = yield* query.readSessionList(scope, options);
			const delta = yield* query.readSessionList(scope, {
				...options,
				after: before.version,
			});
			for (const now of after.rows) {
				const old = before.rows.find(({ item }) => item.id === now.item.id);
				if (!old) continue;
				expect(now.item.updatedAt, "F3 overlay preserves recency").toBe(
					old.item.updatedAt,
				);
				if (old.version === now.version) continue;
				expect(
					advances
						.slice(start)
						.some(
							(advance) =>
								advance.version >= now.version &&
								advance.sessionIds.includes(id) &&
								advance.collections.includes("sidebar"),
						),
					"F1 overlay wakes its reader",
				).toBe(true);
				expect(
					delta.rows.map(({ item }) => item.id),
					"F1 ranged read includes the overlay",
				).toContain(now.item.id);
			}
		});

	// Parents can form cycles, so this collects instead of recursing.
	const subtree = (id: string): string[] => {
		const found = new Set([id]);
		for (const at of found)
			for (const [child, parent] of parents)
				if (parent === at) found.add(child);
		return [...found];
	};

	/** The events for a command, or undefined when the model rejects it. */
	const plan = (command: Command) => {
		const exists = "id" in command && parents.has(command.id);
		const run = Effect.asVoid;
		switch (command.kind) {
			case "create": {
				const { id, parent } = command;
				// Match the upsert's placement: a legacy Fork names its source,
				// not its parent. Fork sources and side-thread flags survive later
				// creates. Re-check the retained parent of a synthetic orphan (yeby).
				const source =
					parent !== undefined && (command.fork || command.side)
						? parent
						: forkSources.get(id);
				const side =
					sideThreads.has(id) || (command.side && parent !== undefined);
				const incomingParent =
					command.fork && !command.side ? undefined : parent;
				const next =
					source !== undefined && !side
						? undefined
						: (incomingParent ?? parents.get(id));
				if (
					(parent !== undefined && !parents.has(parent)) ||
					(next !== undefined && !parents.has(next))
				)
					return undefined;
				const message = `${id}-m${messages++}`;
				parents.set(id, next);
				if (!owners.has(id))
					owners.set(id, command.projectId ?? "test-project");
				if (side) sideThreads.add(id);
				if (source !== undefined) forkSources.set(id, source);
				return run(
					commit([
						event("session.created", id, {
							sessionId: id,
							title: `Session ${id}`,
							provider: "claude",
							...(parent === undefined ? {} : { parentId: parent }),
							...(command.fork && parent !== undefined
								? { forkPointEvent: message }
								: {}),
							...(command.side && parent !== undefined
								? { sideThread: true }
								: {}),
						}),
					]),
				);
			}
			case "reparent": {
				const { id, parent } = command;
				if (!exists || !parents.has(parent)) return undefined;
				parents.set(
					id,
					forkSources.has(id) && !sideThreads.has(id) ? undefined : parent,
				);
				return run(
					commit([
						event("session.created", id, {
							sessionId: id,
							title: `Session ${id}`,
							provider: "claude",
							parentId: parent,
						}),
					]),
				);
			}
			case "orphan": {
				const { id, parent } = command;
				if (!exists || parents.has(parent)) return undefined;
				parents.set(id, parent);
				forkSources.delete(id);
				return run(orphan(id, parent));
			}
			case "delete": {
				if (!exists) return undefined;
				for (const gone of subtree(command.id)) {
					parents.delete(gone);
					owners.delete(gone);
					sideThreads.delete(gone);
					forkSources.delete(gone);
					// Deleting a Source SET NULLs surviving Forks' source links.
					for (const [fork, source] of forkSources)
						if (source === gone) forkSources.delete(fork);
					for (let index = pending.length - 1; index >= 0; index--)
						if (pending[index]?.sessionId === gone) pending.splice(index, 1);
				}
				return run(
					commit([
						event("session.deleted", command.id, {
							sessionId: command.id,
						}),
					]),
				);
			}
			case "status": {
				if (!exists) return undefined;
				const wasRunning = running.has(command.id);
				if (command.status === "busy" || command.status === "retry")
					running.add(command.id);
				else running.delete(command.id);
				return run(
					Effect.andThen(
						commit([
							event("session.status", command.id, {
								sessionId: command.id,
								status: command.status,
							}),
						]),
						// The ledger's hand-over announces a Run that starts or ends.
						wasRunning === running.has(command.id)
							? Effect.void
							: overlay(command.id),
					),
				);
			}
			case "chunk": {
				if (!exists) return undefined;
				const messageId = `${command.id}-m${messages++}`;
				lastMessage.set(command.id, messageId);
				return run(
					commit([
						event("message.created", command.id, {
							messageId,
							role: "assistant",
							sessionId: command.id,
						}),
						event("text.delta", command.id, {
							messageId,
							partId: `${messageId}-text`,
							text: "streamed",
						}),
					]),
				);
			}
			case "turn": {
				if (!exists) return undefined;
				const known = lastMessage.get(command.id);
				const messageId = known ?? `${command.id}-m${messages++}`;
				lastMessage.set(command.id, messageId);
				return run(
					commit([
						...(known === undefined
							? [
									event("message.created", command.id, {
										messageId,
										role: "assistant",
										sessionId: command.id,
									}),
								]
							: []),
						command.error
							? event("turn.error", command.id, {
									messageId,
									error: "failed",
								})
							: event("turn.completed", command.id, { messageId }),
					]),
				);
			}
			case "ask": {
				if (!exists) return undefined;
				const id = `approval-${approvals++}`;
				pending.push({
					id,
					sessionId: command.id,
					question: command.question,
				});
				return run(
					commit([
						command.question
							? event("question.asked", command.id, {
									id,
									sessionId: command.id,
									questions: [],
								})
							: event("permission.asked", command.id, {
									id,
									sessionId: command.id,
									toolName: "Bash",
									input: {},
								}),
					]),
				);
			}
			case "answer": {
				const [answered] = pending.splice(command.pick % pending.length, 1);
				if (answered === undefined) return undefined;
				return run(
					commit([
						answered.question
							? event("question.resolved", answered.sessionId, {
									id: answered.id,
									answers: {},
								})
							: event("permission.resolved", answered.sessionId, {
									id: answered.id,
									decision: "once",
								}),
					]),
				);
			}
			case "seen":
				if (!exists) return undefined;
				return run(markSeen(command.id, Number.MAX_SAFE_INTEGER));
			case "unread":
				if (!exists) return undefined;
				return run(markUnread(command.id));
			case "rename":
				if (!exists) return undefined;
				return run(
					commit([
						event("session.renamed", command.id, {
							sessionId: command.id,
							title: `Renamed ${messages++}`,
						}),
					]),
				);
			case "stamp":
				return Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const commit = yield* makeCommitAndSignal;
					yield* commit.write((_project, stamp) =>
						stamp((version) =>
							sql`UPDATE sessions SET version = ${version}
							WHERE id IN ${sql.in(command.ids)}`.pipe(Effect.as(command.ids)),
						),
					);
				});
			case "registration":
			case "failed-registration":
				return Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const projects = yield* SessionRollupProjects;
					if (!projects)
						throw new Error("registration requires a project copy");
					const before = yield* Ref.get(projects);
					const beforeFeed = yield* read;
					const versions =
						yield* sql`SELECT id, version FROM sessions ORDER BY id`;
					const start = advances.length;
					const changed = [...new Set([...before, ...command.projects])].filter(
						(id) => before.includes(id) !== command.projects.includes(id),
					);
					const departing = before.filter(
						(id) => !command.projects.includes(id),
					);
					const commit = yield* makeUnboundCommitAndSignal;
					let evaluations = 0;
					if (command.kind === "registration") registered = command.projects;
					const write = commit.write(
						(_project, stamp) =>
							Effect.gen(function* () {
								const affected = yield* sql<{ id: string }>`
							SELECT DISTINCT root.id FROM sessions member JOIN sessions root ON root.id = member.root_id
							WHERE member.project_id IN ${sql.in(changed)}
							UNION SELECT id FROM sessions WHERE project_id IN ${sql.in(departing)}`;
								if (affected.length > 0)
									yield* stamp(() =>
										Effect.succeed(affected.map(({ id }) => id)),
									);
								if (command.kind === "failed-registration")
									return yield* Effect.fail("failed registration");
							}),
						{
							registeredProjects: Effect.sync(() => {
								evaluations++;
								return command.projects;
							}),
						},
					);
					if (command.kind === "failed-registration") {
						expect(yield* Effect.flip(write)).toBe("failed registration");
						expect(advances.length, "F6 no registration publication").toBe(
							start,
						);
						expect(
							yield* Ref.get(projects),
							"F6 registered copy unchanged",
						).toEqual(before);
						expect(yield* read, "F6 shell feed unchanged").toEqual(beforeFeed);
					} else {
						yield* write;
						expect(
							yield* Ref.get(projects),
							"registration stores even without an announcement",
						).toEqual(registered);
						if (advances.length === start)
							expect(
								(yield* read).sidebar.version,
								"F8 no version without affected ids",
							).toBe(beforeFeed.sidebar.version);
					}
					expect(evaluations, "registered set evaluated once").toBe(1);
					expect(
						yield* sql`SELECT id, version FROM sessions ORDER BY id`,
						"F8 registration preserves session versions",
					).toEqual(versions);
				});
			case "failed-write":
				return Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const commit = yield* makeCommitAndSignal;
					const events = yield* EventStoreEffectTag;
					const before = yield* read;
					const beforeModel = [...parents];
					const start = advances.length;
					const failedId = `failed-${command.id}`;
					const failure = yield* Effect.flip(
						commit.write((project, stamp, overlay) =>
							Effect.gen(function* () {
								yield* project(
									yield* events.appendBatch([
										canonicalEvent(
											"session.created",
											failedId,
											{
												sessionId: failedId,
												title: "Rolled back",
												provider: "claude",
											},
											{ provider: "claude", createdAt: clock },
										),
									]),
								);
								yield* stamp((version) =>
									sql`UPDATE sessions SET version = ${version}
							WHERE id = ${command.id}`.pipe(Effect.as([command.id])),
								);
								yield* overlay([failedId, command.id]);
								return yield* Effect.fail("failed write");
							}),
						),
					);
					expect(failure, "F6 reaches the deliberate failure").toBe(
						"failed write",
					);
					expect(advances.length, "F6 no publication").toBe(start);
					expect(yield* read, "F6 shell feed unchanged").toEqual(before);
					expect([...parents], "F6 model unchanged").toEqual(beforeModel);
				});
			case "background":
				if (!exists) return undefined;
				if (command.work === undefined) background.delete(command.id);
				else
					background.set(command.id, {
						work: command.work,
						tasks: [
							{
								id: `${command.id}-task`,
								type: "local_bash",
								description: "watch",
								firstSeenAt: 1,
							},
						],
					});
				return run(overlay(command.id));
		}
	};

	const read = Effect.gen(function* () {
		const readQuery = yield* ReadQueryEffectTag;
		const sidebar = yield* readQuery.readSessionList(readScope(), {
			backgroundOf,
			activityOf,
		});
		const oracle = yield* readQuery.listSessionInfos(readScope(), {
			roots: true,
			backgroundOf,
			activityOf,
		});
		// The range interface: a delta from the last read names exactly the
		// rows whose version moved past it.
		const delta = yield* readQuery.readSessionList(readScope(), {
			after: readVersion,
			backgroundOf,
			activityOf,
		});
		const stored = yield* readQuery.readSessionList(readScope());
		return { sidebar, oracle, delta, stored };
	});

	// The sessions in the store, not the model: a rebuild replays the events,
	// and an orphan write is none, so the replay deletes what it left behind.
	const storedIds = Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const rows = yield* sql<{ id: string }>`SELECT id FROM sessions`;
		return new Set(rows.map((row) => row.id));
	});

	/** A device that held `from` applies the catch-up past it: removes, rows. */
	const resume = (from: (typeof devices)[number]) =>
		Effect.gen(function* () {
			const readQuery = yield* ReadQueryEffectTag;
			const caught = yield* readQuery.readSessionList(readScope(), {
				after: from.version,
				backgroundOf,
				activityOf,
			});
			const exists = yield* storedIds;
			expect(caught.removedSince, "tombstones cover it").toBeLessThanOrEqual(
				from.version,
			);
			const items = new Map(
				[...from.items].filter(([id]) =>
					registered.includes(owners.get(id) ?? ""),
				),
			);
			for (const { id, version, deleted } of caught.removed ?? []) {
				expect(version, `${id} left inside the range`).toBeGreaterThan(
					from.version,
				);
				expect(deleted, `${id} deleted`).toBe(!exists.has(id));
				items.delete(id);
			}
			// Every session that is gone since, child or root, is told as deleted.
			const deleted = new Set(
				(caught.removed ?? []).flatMap(({ id, deleted }) =>
					deleted ? [id] : [],
				),
			);
			expect(
				[...from.sessions].filter(
					(id) =>
						!exists.has(id) &&
						!deleted.has(id) &&
						registered.includes(from.owners.get(id) ?? ""),
				),
				"deleted without a tombstone",
			).toEqual([]);
			for (const { item } of caught.rows) items.set(item.id, visible(item));
			return Object.fromEntries(items);
		});

	/** Check the sidebar against the full computation and the last read. */
	const check = (command: Command | undefined) =>
		Effect.gen(function* () {
			const { sidebar, oracle, delta, stored } = yield* read;
			expect(byId(sidebar.rows.map(({ item }) => visible(item)))).toEqual(
				byId(oracle.map(visible)),
			);
			expect(
				sidebar,
				"a base shows absence, not tombstones",
			).not.toHaveProperty("removed");
			const oracleUpdatedAt = new Map(
				oracle.map((item) => [item.id, item.updatedAt]),
			);
			const storedItems = new Map(
				stored.rows.map(({ item }) => [item.id, JSON.stringify(visible(item))]),
			);
			const next = new Map(
				sidebar.rows.map(({ item, version }) => [
					item.id,
					{
						item: visible(item),
						stored: storedItems.get(item.id) ?? "",
						updatedAt: item.updatedAt,
						version,
					},
				]),
			);
			for (const [id, now] of next) {
				const before = shown.get(id);
				if (before === undefined) {
					expect(now.version).toBeGreaterThan(readVersion);
					continue;
				}
				// Background work shown as attention can hide a change underneath
				// (an unread child), which still moves the row.
				const changed =
					JSON.stringify(byId([before.item])) !==
						JSON.stringify(byId([now.item])) || before.stored !== now.stored;
				if (changed) {
					expect(now.version, `${id} changed`).toBeGreaterThan(before.version);
					// F3: only an overlay keeps recency; a family change moves it
					// even when the root's own stored row is unchanged.
					expect(now.updatedAt).toBe(
						overlaid && before.stored === now.stored
							? before.updatedAt
							: oracleUpdatedAt.get(id),
					);
					if (overlaid && command && "id" in command) {
						expect(
							advances.some(
								(advance) =>
									advance.version >= now.version &&
									advance.sessionIds.includes(command.id) &&
									advance.collections.includes("sidebar"),
							),
							"F1 changed overlay wakes its reader",
						).toBe(true);
						expect(delta.rows.map(({ item }) => item.id)).toContain(id);
					}
				} else if (command !== undefined && QUIET.has(command.kind)) {
					expect(now.version, `${id} unchanged`).toBe(before.version);
					expect(now.updatedAt).toBe(before.updatedAt);
				}
			}
			expect(
				delta.rows.map(({ item }) => item.id).sort(),
				"a delta names the moved rows",
			).toEqual(
				[...next]
					.filter(([, now]) => now.version > readVersion)
					.map(([id]) => id)
					.sort(),
			);
			// Every family shown at the last read and gone now left a tombstone
			// past it, and nothing shown now is reported gone.
			const left = (delta.removed ?? []).map(({ id }) => id);
			expect(
				left.filter((id) => next.has(id)),
				"removed but shown",
			).toEqual([]);
			expect(
				[...shown.keys()].filter(
					(id) =>
						!next.has(id) &&
						!left.includes(id) &&
						registered.includes(owners.get(id) ?? "test-project"),
				),
				"gone without a tombstone",
			).toEqual([]);
			// Devices that held the sidebar at the first, a middle and the last
			// check all catch up to what it is now.
			const now = Object.fromEntries(
				sidebar.rows.map(({ item }) => [item.id, visible(item)]),
			);
			for (const from of new Set([
				devices[0],
				devices[devices.length >> 1],
				devices.at(-1),
			]))
				if (from !== undefined)
					expect(yield* resume(from), `resumed from ${from.version}`).toEqual(
						now,
					);
			devices.push({
				version: sidebar.version,
				items: new Map(Object.entries(now)),
				sessions: yield* storedIds,
				owners: new Map(owners),
			});
			shown = next;
			readVersion = sidebar.version;
			return next;
		});

	const apply = (command: Command) =>
		store.runPromise(
			Effect.flatMap(SqlClient.SqlClient, (sql) =>
				Effect.gen(function* () {
					advances.length = 0;
					overlaid = false;
					const step = plan(command);
					if (step === undefined) return shown;
					yield* step;
					if (command.kind === "create" || command.kind === "rename")
						expect(
							advances.flatMap((advance) =>
								registered.includes(owners.get(command.id) ?? "")
									? advance.sessionIds
									: advance.removedSessionIds,
							),
							"F5 the next write uses committed registration",
						).toContain(command.id);
					expect(
						yield* sql`SELECT 1 FROM session_sidebar WHERE version > ${publishedVersion} LIMIT 1`,
						"F2 no unannounced sidebar move",
					).toEqual([]);
					return yield* check(command);
				}).pipe(
					Effect.provideService(SessionEventBusTag, bus(sql)),
					Effect.provideServiceEffect(
						UnboundEventStoreEffectTag,
						makeUnboundEventStoreEffect,
					),
				),
			),
		);

	/** Replay every event from scratch, as a rebuild after a restart. */
	const rebuild = () =>
		store.runPromise(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const runner = yield* ProjectionRunnerEffectTag;
				yield* sql`DELETE FROM sessions`;
				yield* sql`DELETE FROM pending_approvals`;
				yield* sql`UPDATE projector_cursors SET last_applied_seq = 0`;
				yield* runner.recover();
				// Devices are kept: each must catch up across the replay.
				shown = new Map();
				readVersion = -1;
				return yield* check(undefined);
			}),
		);

	/** Run the migration's backfill again: it must agree with the upkeep. */
	const backfill = () =>
		store.runPromise(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const roots = sql<{ id: string; root_id: string | null }>`
					SELECT id, root_id FROM sessions ORDER BY id`;
				const kept = yield* roots;
				yield* sql`DROP TABLE session_sidebar`;
				yield* sql`DROP TABLE session_sidebar_horizon`;
				yield* sql`DROP INDEX idx_sessions_root`;
				yield* sql`ALTER TABLE sessions DROP COLUMN root_id`;
				// Replay only the sidebar backfill and tombstone migrations. Later
				// lineage migrations cannot adopt deliberately orphaned test rows.
				yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id IN (38, 39)`;
				expect(yield* makeEffectSqlMigrator()).toEqual([
					[38, "session_sidebar"],
					[39, "session_sidebar_tombstones"],
				]);
				expect(yield* roots, "backfilled roots").toEqual(kept);
				// Tombstones went with the dropped table; no device resumes past it.
				devices = [];
				shown = new Map();
				readVersion = -1;
				return yield* check(undefined);
			}),
		);

	return { apply, rebuild, backfill, shown: () => shown };
};

const ids = ["a", "b", "c", "d", "e"] as const;
const id = fc.constantFrom(...ids);
const command: fc.Arbitrary<Command> = fc.oneof(
	{
		weight: 4,
		arbitrary: fc.record({
			kind: fc.constant("create" as const),
			id,
			projectId: fc.constantFrom("test-project", "other-project"),
			// Half are roots, or few sessions would ever exist.
			parent: fc.option(id, { nil: undefined, freq: 2 }),
			side: fc.boolean(),
			fork: fc.boolean(),
		}),
	},
	fc.record({ kind: fc.constant("reparent" as const), id, parent: id }),
	fc.record({ kind: fc.constant("orphan" as const), id, parent: id }),
	fc.record({ kind: fc.constant("delete" as const), id }),
	{
		weight: 3,
		arbitrary: fc.record({
			kind: fc.constant("status" as const),
			id,
			status: fc.constantFrom("idle", "busy", "retry", "error"),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({ kind: fc.constant("chunk" as const), id }),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant("turn" as const),
			id,
			error: fc.boolean(),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant("ask" as const),
			id,
			question: fc.boolean(),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant("answer" as const),
			pick: fc.nat(),
		}),
	},
	fc.record({ kind: fc.constant("seen" as const), id }),
	fc.record({ kind: fc.constant("unread" as const), id }),
	fc.record({ kind: fc.constant("rename" as const), id }),
	fc.record({
		kind: fc.constant("stamp" as const),
		ids: fc.array(id, { minLength: 1, maxLength: 5 }),
	}),
	fc.record({ kind: fc.constant("failed-write" as const), id }),
	fc.record({
		kind: fc.constantFrom(
			"registration" as const,
			"failed-registration" as const,
		),
		projects: fc.subarray(["test-project", "other-project"]),
	}),
	fc.record({
		kind: fc.constant("background" as const),
		id,
		work: fc.option(fc.constantFrom("working", "monitoring"), {
			nil: undefined,
		}),
	}),
);

const run = async (
	commands: readonly Command[],
	options: { readonly backfill?: boolean; readonly rebuild?: boolean } = {},
) => {
	const store = openStore(
		":memory:",
		Ref.makeUnsafe<readonly string[]>(["test-project", "other-project"]),
	);
	try {
		const sidebar = scenario(store);
		for (const next of commands) await sidebar.apply(next);
		if (options.backfill) {
			// Offline migrations see the whole store, before startup reapplies registration.
			await sidebar.apply({
				kind: "registration",
				projects: ["test-project", "other-project"],
			});
			await sidebar.backfill();
		}
		if (options.rebuild) await sidebar.rebuild();
		return sidebar.shown();
	} finally {
		await store.dispose();
	}
};

const root = (id: string): Command => ({
	kind: "create",
	id,
	side: false,
	fork: false,
});
const child = (
	id: string,
	parent: string,
	options: { readonly side?: boolean; readonly fork?: boolean } = {},
): Command => ({
	kind: "create",
	id,
	parent,
	side: options.side ?? false,
	fork: options.fork ?? false,
});

describe("sidebar table against the full computation", () => {
	it("publishes registration with its new copy, classifies the next write, and rolls failure back", async () => {
		await run([
			{ kind: "registration", projects: ["test-project"] },
			root("a"),
			{
				kind: "create",
				projectId: "other-project",
				side: false,
				fork: false,
				id: "b",
			},
			{ kind: "ask", id: "b", question: false },
			{ kind: "registration", projects: ["test-project", "other-project"] },
			{
				kind: "create",
				id: "c",
				projectId: "other-project",
				side: false,
				fork: false,
			},
			{ kind: "rename", id: "b" },
			{ kind: "failed-registration", projects: ["test-project"] },
			{ kind: "registration", projects: ["test-project"] },
			{ kind: "rename", id: "b" },
			{ kind: "orphan", id: "b", parent: "missing" },
			{ kind: "registration", projects: ["test-project", "other-project"] },
		]);
	});
	it("announces mixed live and deleted stamps and rolls failed writes back", async () => {
		await run([
			{ kind: "stamp", ids: ["a"] },
			root("a"),
			{ kind: "stamp", ids: ["a"] },
			root("b"),
			{ kind: "delete", id: "b" },
			{ kind: "stamp", ids: ["a", "b"] },
			{ kind: "failed-write", id: "a" },
			{ kind: "stamp", ids: ["a", "b"] },
		]);
	});
	it("refreshes a pre-ownership migration row without provider_runs", async () => {
		const store = openStore(":memory:");
		try {
			await store.runPromise(
				Effect.gen(function* () {
					const commit = yield* makeCommitAndSignal;
					const sql = yield* SqlClient.SqlClient;
					yield* commit([
						canonicalEvent("session.created", "legacy", {
							sessionId: "legacy",
							title: "Legacy",
							provider: "claude",
						}),
					]);
					yield* sql`DROP TABLE provider_runs`;
					yield* sql`DELETE FROM session_sidebar`;
					yield* commit.write((_project, stamp) =>
						stamp(() => Effect.succeed(["legacy"])),
					);
					expect(
						yield* sql`SELECT json_extract(row, '$.session.title') AS title,
					json_extract(row, '$.onlyRetainedSteers') AS retained FROM session_sidebar WHERE session_id = 'legacy'`,
					).toEqual([{ title: "Legacy", retained: null }]);
				}),
			);
		} finally {
			await store.dispose();
		}
	});

	it("matches it, and moves versions only on visible changes, for any command sequence", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(command, { minLength: 10, maxLength: 40 }),
				async (commands) => {
					await run(commands, { backfill: true, rebuild: true });
				},
			),
			{ numRuns: 60 },
		);
	}, 120_000);

	it("moves recency when a running session joins a family", async () => {
		// A shrunk property counterexample: the root's stored row is unchanged,
		// but its family gained a running child, which is a content change.
		await run(
			[
				root("e"),
				{ kind: "turn", id: "e", error: false },
				root("a"),
				{ kind: "status", id: "a", status: "retry" },
				{ kind: "chunk", id: "a" },
				{ kind: "orphan", id: "a", parent: "a" },
				{ kind: "turn", id: "a", error: false },
				child("a", "e"),
			],
			{ backfill: true, rebuild: true },
		);
	});

	it("tells a resuming device of deleted children, and of a re-created session that is not a root", async () => {
		// The last check resumes the first device, which held d, and a middle
		// one, which held b and c.
		const shown = await run([
			root("d"),
			root("a"),
			child("b", "a"),
			child("c", "b"),
			{ kind: "delete", id: "b" },
			{ kind: "delete", id: "d" },
			child("d", "a"),
		]);
		expect([...shown.keys()]).toEqual(["a"]);
	});

	it("moves a row whose stored change background work hides", async () => {
		// Found by 36,000 property runs: the root's attention shows "working",
		// so its child turning unread changes the stored row and nothing seen.
		await run([
			root("c"),
			child("b", "c", { fork: true }),
			{ kind: "background", id: "c", work: "working" },
			{ kind: "unread", id: "b" },
		]);
	});

	it("moves no root row for an overlay on a member outside the registered projects", async () => {
		// Found by the property under load: the member's project is unregistered, so its advance
		// names only that project and never wakes the root's reader.
		await run([
			{ kind: "registration", projects: ["test-project"] },
			root("a"),
			{
				kind: "create",
				id: "b",
				parent: "a",
				projectId: "other-project",
				side: false,
				fork: false,
			},
			{ kind: "background", id: "b" },
		]);
	});

	it("tells a device of an orphan the replay deletes with its old parent", async () => {
		// Found by 36,000 property runs: the orphan write is no event, so the
		// rebuild deletes d with e, and the device that held d must learn it.
		await run(
			[
				root("e"),
				child("d", "e"),
				{ kind: "orphan", id: "d", parent: "a" },
				{ kind: "delete", id: "e" },
			],
			{ rebuild: true },
		);
	});

	it("does not re-create an orphan, whose stored parent is missing (yeby)", async () => {
		// The shrunk sequences that failed the foreign key on the re-create.
		await run([
			root("a"),
			{ kind: "background", id: "a" },
			{ kind: "orphan", id: "a", parent: "a" },
			{ kind: "orphan", id: "a", parent: "e" },
			root("a"),
		]);
		await run([root("b"), { kind: "orphan", id: "b", parent: "a" }, root("b")]);
		// Seed 1186852895, without the padding the minimum length adds: a legacy
		// Fork sends no parent, so a Side Thread, whose flag sticks, keeps its
		// stored one.
		await run([
			root("b"),
			child("b", "b", { side: true }),
			{ kind: "orphan", id: "b", parent: "a" },
			child("b", "b", { fork: true }),
		]);
	});

	it("does not re-create an orphaned side thread through a legacy Fork", async () => {
		// Found by seeds 1107721780 and -1748815384: the Fork names a source,
		// so the side thread retains its missing parent.
		await run([
			root("d"),
			child("a", "d", { side: true }),
			{ kind: "orphan", id: "a", parent: "b" },
			child("a", "a", { fork: true }),
		]);
	});

	it("can delete the former parent of a synthetic orphaned side thread", async () => {
		// Seed 1012664611: the orphan fixture must detach both lineage links.
		await run(
			[
				root("b"),
				child("a", "b", { side: true }),
				{ kind: "orphan", id: "a", parent: "c" },
				{ kind: "delete", id: "b" },
				{ kind: "ask", id: "a", question: false },
				{ kind: "chunk", id: "a" },
				root("a"),
				{ kind: "unread", id: "a" },
				root("a"),
				{ kind: "status", id: "a", status: "idle" },
				{ kind: "orphan", id: "a", parent: "a" },
				{ kind: "answer", pick: 0 },
				root("a"),
			],
			{ backfill: true, rebuild: true },
		);
	});

	it("shows no orphan or parent cycle, as the full list does not, and backfills them alike", async () => {
		const shown = await run(
			[
				root("a"),
				child("b", "a"),
				child("c", "b"),
				{ kind: "status", id: "c", status: "busy" },
				// b and c close a cycle and leave a's family.
				{ kind: "reparent", id: "b", parent: "c" },
				child("d", "a"),
				{ kind: "orphan", id: "d", parent: "e" },
				{ kind: "ask", id: "d", question: true },
			],
			{ backfill: true },
		);
		expect([...shown.keys()]).toEqual(["a"]);
		expect(shown.get("a")?.item.attention).toBe("idle");
		// The missing parent arriving adopts the orphan.
		const adopted = await run([
			root("a"),
			{ kind: "orphan", id: "a", parent: "e" },
			{ kind: "ask", id: "a", question: true },
			root("e"),
		]);
		expect([...adopted.keys()]).toEqual(["e"]);
		expect(adopted.get("e")?.item.attention).toBe("needs-reply");
	});

	it("refreshes both families when a child moves, and drops a root that gains a parent", async () => {
		const shown = await run([
			root("a"),
			root("b"),
			child("c", "a"),
			{ kind: "status", id: "c", status: "busy" },
			{ kind: "reparent", id: "c", parent: "b" },
			{ kind: "reparent", id: "b", parent: "a" },
		]);
		expect([...shown.keys()]).toEqual(["a"]);
		expect(shown.get("a")?.item.processing).toBe(true);
	});

	it("drops a deleted member from the roll-up and a deleted root from the table", async () => {
		const shown = await run([
			root("a"),
			root("b"),
			child("c", "a"),
			{ kind: "ask", id: "c", question: true },
			{ kind: "delete", id: "c" },
			{ kind: "delete", id: "b" },
		]);
		expect([...shown.keys()]).toEqual(["a"]);
		expect(shown.get("a")?.item.pendingQuestionCount).toBeUndefined();
	});

	it("keeps side-thread activity off the root but lets its prompts through", async () => {
		const shown = await run([
			root("a"),
			child("s", "a", { side: true, fork: true }),
			child("t", "s"),
			{ kind: "status", id: "t", status: "busy" },
			{ kind: "ask", id: "t", question: false },
		]);
		expect(shown.get("a")?.item.processing).toBeUndefined();
		expect(shown.get("a")?.item.pendingPermissionCount).toBe(1);
		expect(shown.has("s")).toBe(false);
	});

	it("clears a pending count in the commit that answers it", async () => {
		const shown = await run([
			root("a"),
			child("b", "a"),
			{ kind: "ask", id: "b", question: true },
			{ kind: "ask", id: "a", question: false },
			{ kind: "answer", pick: 0 },
			{ kind: "answer", pick: 0 },
		]);
		expect(shown.get("a")?.item.attention).toBe("idle");
	});

	it("keeps a Fork's unread on its own row and clears it through the seen writer", async () => {
		const marked = await run([
			root("a"),
			child("f", "a", { fork: true }),
			{ kind: "turn", id: "f", error: false },
			{ kind: "unread", id: "f" },
		]);
		expect(marked.get("f")?.item.attention).toBe("done-unread");
		expect(marked.get("a")?.item.attention).toBe("idle");
		const seen = await run([
			root("a"),
			child("f", "a", { fork: true }),
			{ kind: "turn", id: "f", error: false },
			{ kind: "seen", id: "f" },
		]);
		expect(seen.get("a")?.item.attention).toBe("idle");
		expect(seen.get("f")?.item.attention).toBe("idle");
	});

	it("refreshes a surviving Fork when its Source is deleted with an owner", async () => {
		const shown = await run([
			root("a"),
			child("b", "a"),
			child("f", "b", { fork: true }),
			{ kind: "delete", id: "a" },
		]);
		expect([...shown.keys()]).toEqual(["f"]);
		expect(shown.get("f")?.item).not.toHaveProperty("forkedFrom");
	});

	it("moves the root for a change deep in a descendant", async () => {
		const shown = await run([
			root("a"),
			child("b", "a"),
			child("c", "b"),
			child("d", "c"),
			{ kind: "status", id: "d", status: "retry" },
		]);
		expect(shown.get("a")?.item.attention).toBe("working");
	});

	it("keeps the version for a chunk and moves it for a status change or turn end", async () => {
		// The per-step checks assert the versions; this only drives the steps.
		await run([
			root("a"),
			{ kind: "chunk", id: "a" },
			{ kind: "status", id: "a", status: "busy" },
			{ kind: "chunk", id: "a" },
			{ kind: "chunk", id: "a" },
			{ kind: "turn", id: "a", error: false },
			{ kind: "status", id: "a", status: "idle" },
		]);
	});

	it("applies background work at read time and moves the row when it is announced", async () => {
		const shown = await run([
			root("a"),
			child("b", "a"),
			{ kind: "background", id: "b", work: "monitoring" },
		]);
		expect(shown.get("a")?.item.attention).toBe("monitoring");
		expect(shown.get("a")?.item.backgroundWork).toBeUndefined();
	});

	it("brings a family back when it is re-created after removal", async () => {
		const shown = await run([
			root("a"),
			child("b", "a"),
			{ kind: "delete", id: "a" },
			root("a"),
			child("b", "a"),
		]);
		expect([...shown.keys()]).toEqual(["a"]);
	});

	it("catches a resumed device up past a deleted root, a root that gains a parent and a re-created family", async () => {
		// The per-step checks resume a device from the first, a middle and the
		// last earlier check; this drives each removal past them.
		const shown = await run([
			root("a"),
			root("b"),
			root("c"),
			child("d", "a"),
			{ kind: "delete", id: "a" },
			{ kind: "reparent", id: "c", parent: "b" },
			{ kind: "orphan", id: "b", parent: "e" },
			root("a"),
			child("d", "a"),
			{ kind: "status", id: "d", status: "busy" },
			root("e"),
		]);
		expect([...shown.keys()].sort()).toEqual(["a", "e"]);
	});

	it("rebuilds the table when projections are replayed", async () => {
		await run(
			[
				root("a"),
				child("b", "a", { fork: true }),
				{ kind: "ask", id: "b", question: true },
				{ kind: "status", id: "a", status: "busy" },
			],
			{ rebuild: true },
		);
	});
});

describe("sidebar table on the 10k-session fixture", () => {
	let dir: string;
	let store: Store;

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "conduit-sidebar-"));
		const filename = join(dir, "events.db");
		await seedSessionLoadFixture(filename, {
			heavyTurns: 2,
			memberTurns: false,
		});
		store = openStore(filename);
	}, 120_000);

	afterAll(async () => {
		await store?.dispose();
		rmSync(dir, { recursive: true, force: true });
	});

	const compare = Effect.gen(function* () {
		const readQuery = yield* ReadQueryEffectTag;
		const sidebar = yield* readQuery.readSessionList({
			projectIds: ["test-project"],
		});
		const oracle = yield* readQuery.listSessionInfos(
			{ projectIds: ["test-project"] },
			{ roots: true },
		);
		expect(sidebar.rows).toHaveLength(5001);
		expect(byId(sidebar.rows.map(({ item }) => visible(item)))).toEqual(
			byId(oracle.map(visible)),
		);
	});

	it("reads a delta in under 5 ms", async () => {
		const samples = await store.runPromise(
			Effect.gen(function* () {
				const readQuery = yield* ReadQueryEffectTag;
				const commitAndSignal = yield* makeCommitAndSignal;
				const timings: number[] = [];
				let after = (yield* readQuery.readSessionList(
					{ projectIds: ["test-project"] },
					{
						after: Number.MAX_SAFE_INTEGER,
					},
				)).version;
				for (let index = 0; index < 21; index++) {
					yield* commitAndSignal(
						[
							canonicalEvent(
								"session.renamed",
								`load-f${index}`,
								{
									sessionId: `load-f${index}`,
									title: `Renamed ${index}`,
								},
								{ provider: "claude" },
							),
						],
						{ publish: false },
					);
					const started = performance.now();
					const delta = yield* readQuery.readSessionList(
						{ projectIds: ["test-project"] },
						{ after },
					);
					timings.push(performance.now() - started);
					expect(delta.rows.map(({ item }) => item.id)).toEqual([
						`load-f${index}`,
					]);
					after = delta.version;
				}
				return timings.sort((a, b) => a - b);
			}),
		);
		const median = samples[Math.floor(samples.length / 2)] ?? Infinity;
		console.info(`sidebar delta read median ${median.toFixed(2)} ms`);
		expect(median).toBeLessThan(5);
	});

	it("backfills an existing store in one pass over its families", async () => {
		const queries: string[] = [];
		const roots = await store.runPromise(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				// Rebuild the sidebar without rewinding unrelated deployed migrations.
				yield* sql`DROP TABLE session_sidebar`;
				yield* sql`DROP TABLE session_sidebar_horizon`;
				yield* sql`DROP INDEX idx_sessions_root`;
				yield* sql`ALTER TABLE sessions DROP COLUMN root_id`;
				yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id IN (38, 39)`;
				expect(
					yield* makeEffectSqlMigrator().pipe(
						Effect.withTracer(recordQueries(queries)),
					),
				).toEqual([
					[38, "session_sidebar"],
					[39, "session_sidebar_tombstones"],
				]);
				const [roots] = yield* sql<{ count: number }>`
					SELECT COUNT(*) AS count FROM sessions WHERE parent_id IS NULL`;
				return roots?.count ?? 0;
			}),
		);
		// Counts, not timings, which fail whenever the machine is busy. Slow is
		// work per family: every family read in one query, and a statement per
		// root only to write its row. The rest is the migrations' fixed DDL.
		expect(queries.filter((query) => FAMILY_READ.test(query))).toHaveLength(1);
		expect(queries.length).toBeLessThan(roots + 100);
		await store.runPromise(compare);
	}, 30_000);
});

describe("sidebar upkeep in a large family", () => {
	// Counts, not timings. Upkeep reads the whole family, so it has to happen
	// once per commit: once per event makes a commit cost events x family size,
	// all of it inside the write transaction.
	const FAMILY = 1500;

	it("reads the family once per commit, however many events it holds", async () => {
		const store = openStore(":memory:");
		const event = <T extends LiveEventType>(
			type: T,
			sessionId: string,
			data: EventPayloadMap[T],
		) => canonicalEvent(type, sessionId, data, { provider: "claude" });
		const commit = (events: readonly CanonicalEvent[]) =>
			Effect.flatMap(makeCommitAndSignal, (commitAndSignal) =>
				commitAndSignal(events, { publish: false }),
			);
		/** Family reads, each one of every member row, made by one write. */
		const familyReads = async <A, E>(
			write: Effect.Effect<A, E, ManagedRuntime.ManagedRuntime.Services<Store>>,
		) => {
			const queries: string[] = [];
			await store.runPromise(
				write.pipe(Effect.withTracer(recordQueries(queries))),
			);
			return queries.filter((query) => FAMILY_READ.test(query)).length;
		};
		// A deep spine as well as a wide fan.
		const children = Array.from({ length: FAMILY - 1 }, (_, index) => ({
			id: `child-${index}`,
			parent: index < 2 || index % 2 === 0 ? "root" : `child-${index - 2}`,
		}));
		try {
			expect(
				await familyReads(
					commit([
						event("session.created", "root", {
							sessionId: "root",
							title: "root",
							provider: "claude",
						}),
						...children.map(({ id, parent }) =>
							event("session.created", id, {
								sessionId: id,
								title: id,
								provider: "claude",
								parentId: parent,
							}),
						),
					]),
				),
				"creating the family",
			).toBe(1);
			expect(
				await familyReads(
					commit(
						Array.from({ length: 100 }, (_, index) =>
							index % 4 === 0
								? event("question.asked", "child-9", {
										id: `q-${index}`,
										sessionId: "child-9",
										questions: [],
									})
								: index % 4 === 1
									? event("session.status", "child-9", {
											sessionId: "child-9",
											status: index % 8 === 1 ? "busy" : "idle",
										})
									: event("session.variant_changed", "child-9", {
											sessionId: "child-9",
											variant: `v${index}`,
										}),
						),
					),
				),
				"100 events on one child",
			).toBe(1);
			expect(await familyReads(markUnread("root")), "a direct stamp").toBe(1);
			const sidebar = await store.runPromise(
				Effect.flatMap(ReadQueryEffectTag, (readQuery) =>
					readQuery.readSessionList({ projectIds: ["test-project"] }),
				),
			);
			expect(sidebar.rows.map(({ item }) => item.attention)).toEqual([
				"needs-reply",
			]);
		} finally {
			await store.dispose();
		}
	}, 60_000);
});
