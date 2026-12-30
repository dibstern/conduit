import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, it } from "@effect/vitest";
import { Effect, Layer, Queue, Result, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import fc from "fast-check";
import { expect } from "vitest";
import type { RootMessage } from "../../../src/lib/contracts/root-tasks.js";
import type {
	ResumeBase,
	ResumePoint,
	ShellEnvelope,
	ShellProjectsFrame,
} from "../../../src/lib/contracts/ws-rpc.js";
import { AccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import type { ListedRootsRead } from "../../../src/lib/domain/daemon/Services/listed-roots.js";
import {
	makeSessionActivity,
	SessionActivityTag,
} from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { subscribeShellProjects } from "../../../src/lib/domain/daemon/Services/shell-subscription.js";
import {
	SessionEventBusLive,
	SessionEventBusTag,
} from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import {
	loadRoots,
	openSessionsQuery,
	runtimeRootsOf,
} from "../../../src/lib/persistence/effect/root-tasks-store.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import {
	applyListedRoots,
	applyRootMessage,
	type HeldRoot,
	type ListedRoots,
	runKey,
	runsOf,
} from "../../../src/lib/root-tasks.js";
import { deriveRootMessage } from "../../../src/lib/session/session-activity-view.js";
import { makeMockAccountDirectory } from "../../helpers/mock-factories.js";
import {
	archived,
	bash,
	type Cut,
	childStarts,
	commit,
	created,
	deleted,
	deliveries,
	end,
	key,
	process,
	serves,
	start,
	story,
	type Told,
	toolStarts,
	unarchived,
} from "../../helpers/root-task-events.js";

// hyx7k.6: the open runs and statuses of every root that has a row or has something open, sent with
// the session list on its own connection, over the real store and commit seam. How it could fail:
// 1. a connection, first or resumed, is not told of a listed root, one with no open runs included;
// 2. a message carries an ended run, or leaves an open one out;
// 3. a detail learned for an open run writes only a tool row, and the message never says it, or a
//    session row is written so that it does;
// 4. an advance reads roots it does not name, or a repeat of what was sent is sent again;
// 5. a session that leaves a family, by a fork or a deletion, keeps its status in the old root;
// 6. a list that fell behind, or whose projects changed on one connection, shows what was so before;
// 7. a root that leaves the list while it runs is dropped, or one with nothing open is still held;
// 8. a root listed for the first time while connected is never sent;
// 9. the change that alters a root arrives between the list's read and the root's, and is missed;
// 10. a run that ended while the browser was away stays open in the browser;
// 11. a side thread's or a fork's runs count in the root it came from;
// 12. a root with no row is never sent, though it runs as the list is read or starts to later;
// 13. a root with no row, or one deleted, is held as running after its work ended;
// 14. a root of a project the list does not cover is sent;
// 15. a browser that comes back keeps a root that ended, or was deleted, while it was away.

const frame = (...slugs: string[]): ShellProjectsFrame => ({
	_tag: "projects",
	projects: slugs.map((slug) => ({
		slug,
		title: slug,
		folders: [`/work/${slug}`],
	})),
});

const makeLayer = () => {
	const dir = mkdtempSync(join(tmpdir(), "conduit-listed-roots-"));
	return Layer.mergeAll(
		makePersistenceEffectLayer(
			join(dir, "events.db"),
			"test-project",
			undefined,
			SessionEventBusLive,
		),
		SessionEventBusLive,
		Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
		Layer.effect(SessionActivityTag, makeSessionActivity),
		Layer.effectDiscard(
			Effect.addFinalizer(() =>
				Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
			),
		),
	);
};
const inStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	effect.pipe(Effect.provide(makeLayer(), { local: true }));

interface Resume {
	readonly resumeFromSequence?: number;
	readonly resumeBase?: ResumeBase;
	readonly resumePoint?: ResumePoint | undefined;
}

/**
 * One browser's session list: the rows listed, and each root as its messages leave it, from what
 * the browser `had` before.
 */
const connect = (
	resume: Resume = {},
	first = frame("test-project"),
	had: ListedRoots = new Map(),
) =>
	Effect.gen(function* () {
		const frames = yield* Queue.unbounded<ShellProjectsFrame>();
		yield* Queue.offer(frames, first);
		const queue = yield* Queue.unbounded<ShellEnvelope>();
		yield* Stream.runForEach(
			subscribeShellProjects(resume, Stream.fromQueue(frames), {}),
			(envelope) => Queue.offer(queue, envelope),
		).pipe(Effect.forkScoped);
		const rows = new Set<string>();
		let held = had;
		const ended: string[] = [];
		const take = Effect.map(Queue.take(queue), (envelope) => {
			if (envelope._tag === "snapshot") {
				rows.clear();
				for (const { id } of envelope.rows) rows.add(id);
			} else if (envelope._tag === "upsert") rows.add(envelope.item.id);
			else if (envelope._tag === "remove") rows.delete(envelope.id);
			else if (envelope._tag === "roots") {
				for (const root of envelope.roots)
					ended.push(...root.ended.map((run) => run.key.taskId));
				held = applyListedRoots(held, envelope);
			}
			return envelope;
		});
		const next: Effect.Effect<readonly RootMessage[]> = Effect.suspend(() =>
			Effect.flatMap(take, (envelope) =>
				envelope._tag === "roots" ? Effect.succeed(envelope.roots) : next,
			),
		);
		return {
			/** The next roots message, past any rows before it. */
			next,
			take,
			frames,
			rows,
			get held() {
				return held;
			},
			/** Every ended run it was ever sent. */
			ended,
		};
	});

/** The roots each later read of the list asks the store for, until the scope closes. */
const readsFrom = Effect.gen(function* () {
	const reads: string[][] = [];
	const heard = (read: unknown) => {
		reads.push([...(read as ListedRootsRead).rootIds].sort());
	};
	subscribe("conduit:listed-roots-read", heard);
	yield* Effect.addFinalizer(() =>
		Effect.sync(() => unsubscribe("conduit:listed-roots-read", heard)),
	);
	return reads;
});

const tasks = (runs: RootMessage["open"]) => runs.map((run) => run.key.taskId);
const sessionVersion = (id: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [row] = yield* sql<{ version: number; sidebar: number | null }>`
			SELECT version, (SELECT version FROM session_sidebar WHERE session_id = ${id}) AS sidebar
			FROM sessions WHERE id = ${id}`;
		return row;
	});

const seed = commit(
	created("a"),
	created("a-c", { parentId: "a" }),
	created("b"),
	created("quiet"),
	process("a"),
	process("b"),
);

describe("[hyx7k.6] the session list's roots", () => {
	it.effect(
		"what is open is found without reading the Task Runs that have ended",
		() =>
			inStore(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					const plan = yield* sql.unsafe<{ detail: string }>(
						`EXPLAIN QUERY PLAN ${openSessionsQuery}`,
					);
					expect(plan.map(({ detail }) => detail)).toContain(
						"SCAN record USING INDEX idx_run_ledger_records_open",
					);
				}),
			),
	);

	it.effect(
		"a connection is sent every listed root, with its open runs and never an ended one",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(
						start("one", {}, "a"),
						start("done", {}, "a"),
						end("done", "a"),
						childStarts("a-c", "one"),
					);
					const list = yield* connect();
					const roots = yield* list.next;
					expect(
						Object.fromEntries(
							roots.map((root) => [
								root.rootId,
								{ open: tasks(root.open), statuses: root.statuses },
							]),
						),
					).toEqual({
						a: { open: ["one"], statuses: { a: "working", "a-c": "working" } },
						b: { open: [], statuses: { b: "idle" } },
						quiet: { open: [], statuses: { quiet: "idle" } },
					});
					yield* commit(end("one", "a"));
					expect(yield* list.next).toMatchObject([
						{ rootId: "a", open: [], ended: [] },
					]);
					expect(list.ended).toEqual([]);
				}),
			),
	);

	it.effect(
		"a run that ended while the browser was away is open no more once it is back",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(start("one", {}, "a"));
					const { held, resume } = yield* Effect.scoped(
						Effect.gen(function* () {
							const list = yield* connect();
							let resume: Resume = {};
							while (!list.held.has("a")) {
								const envelope = yield* list.take;
								if (envelope._tag === "snapshot")
									resume = {
										resumeFromSequence: envelope.sequence,
										resumePoint: envelope.resumePoint,
									};
							}
							return { held: list.held.get("a"), resume };
						}),
					);
					expect(runsOf(held, "a").map(({ state }) => state)).toEqual(["open"]);
					yield* commit(end("one", "a"));
					const back = yield* connect(resume);
					const seen: ShellEnvelope["_tag"][] = [];
					while (!seen.includes("roots")) seen.push((yield* back.take)._tag);
					// It resumed: the list itself was not sent again.
					expect(seen).not.toContain("snapshot");
					const fresh = back.held.get("a");
					expect([...back.held.keys()].sort()).toEqual(["a", "b", "quiet"]);
					expect(fresh && runsOf(fresh, "a")).toEqual([]);
				}),
			),
	);

	it.effect(
		"a detail learned for an open run is sent, and no session row is written for it",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(
						toolStarts("one", bash(""), "a"),
						start("one", { taskType: "local_bash" }, "a"),
					);
					const list = yield* connect();
					yield* list.next;
					const before = yield* sessionVersion("a");
					yield* commit(
						canonicalEvent(
							"tool.running",
							"a",
							{
								messageId: "m-a-one",
								partId: "p-a-one",
								input: bash("pnpm build"),
							},
							{ provider: "claude", createdAt: 9_000, metadata: {} },
						),
					);
					expect(yield* list.next).toMatchObject([
						{ rootId: "a", open: [{ detail: "pnpm build" }] },
					]);
					expect((yield* sessionVersion("a"))?.sidebar).toBe(before?.sidebar);
				}),
			),
	);

	it.effect("an advance reads only the roots whose family it names", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(
					created("side", { parentId: "a", sideThread: true }),
					process("side"),
				);
				const list = yield* connect();
				yield* list.next;
				const reads = yield* readsFrom;
				// A side thread is its own root, sent while it runs though the list shows no row for it.
				yield* commit(start("aside", {}, "side"));
				expect((yield* list.next).map(({ rootId }) => rootId)).toEqual([
					"side",
				]);
				yield* commit(start("one", {}, "b"));
				expect((yield* list.next).map(({ rootId }) => rootId)).toEqual(["b"]);
				expect(reads).toEqual([["side"], ["b"]]);
			}),
		),
	);

	it.effect("a session that leaves a family leaves its root's statuses", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(created("a-d", { parentId: "a" }));
				const list = yield* connect();
				yield* list.next;
				/** The fork is a root of its own, which another message may list first. */
				const statusesOfA: Effect.Effect<string[]> = Effect.suspend(() =>
					Effect.flatMap(list.next, (roots) => {
						const a = roots.find(({ rootId }) => rootId === "a");
						return a
							? Effect.succeed(Object.keys(a.statuses).sort())
							: statusesOfA;
					}),
				);
				yield* commit(
					canonicalEvent(
						"session.forked",
						"a-c",
						{ sessionId: "a-c", parentId: "a" },
						{ provider: "claude", createdAt: 9_000, metadata: {} },
					),
				);
				expect(yield* statusesOfA).toEqual(["a", "a-d"]);
				yield* commit(deleted("a-d"));
				expect(yield* statusesOfA).toEqual(["a"]);
			}),
		),
	);

	it.effect("a root is sent as it joins the list", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				const list = yield* connect();
				yield* list.next;
				yield* commit(created("new"), process("new"), start("n", {}, "new"));
				expect(yield* list.next).toMatchObject([
					{ rootId: "new", open: [{ key: key("n") }] },
				]);
			}),
		),
	);

	it.effect(
		"a connection is sent the roots without a row that have something open, in its projects",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					const sql = yield* SqlClient.SqlClient;
					for (const id of ["runs", "serves", "turns", "done", "elsewhere"])
						yield* commit(created(id), process(id));
					yield* commit(
						start("one", {}, "runs"),
						start("s", { taskType: "local_bash" }, "serves"),
						serves("s", "serves"),
						end("s", "serves"),
						created("turns-c", { parentId: "turns" }),
						childStarts("turns-c", "untold"),
						start("over", {}, "done"),
						end("over", "done"),
						start("theirs", {}, "elsewhere"),
					);
					for (const id of ["runs", "serves", "turns", "done", "elsewhere"])
						yield* commit(archived(id));
					yield* sql`UPDATE sessions SET project_id = 'other' WHERE id = 'elsewhere'`;
					const list = yield* connect();
					const roots = yield* list.next;
					expect(list.rows).toEqual(new Set(["a", "b", "quiet"]));
					expect(
						Object.fromEntries(
							roots.map(({ rootId, open, statuses }) => [
								rootId,
								{ open: tasks(open), status: statuses[rootId] },
							]),
						),
					).toEqual({
						a: { open: [], status: "idle" },
						b: { open: [], status: "idle" },
						quiet: { open: [], status: "idle" },
						runs: { open: ["one"], status: "working" },
						serves: { open: [], status: "serving" },
						turns: { open: [], status: "working" },
					});
					// Another project's root is no more this connection's to send when it changes.
					const bus = yield* SessionEventBusTag;
					const [counter] = yield* sql<{ value: number }>`
						SELECT value FROM read_model_counter WHERE id = 1`;
					yield* bus.publishAdvance({
						version: counter?.value ?? 0,
						projectIds: ["other"],
						collections: ["sessions"],
						sessionIds: ["elsewhere"],
						removedSessionIds: [],
					});
					yield* commit(start("mine", {}, "a"));
					expect((yield* list.next).map(({ rootId }) => rootId)).toEqual(["a"]);
				}),
			),
	);

	it.effect(
		"an archived root is held while its work runs, and no longer, and again when more starts",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(start("one", {}, "a"), start("two", {}, "a"));
					const list = yield* connect();
					yield* list.next;
					yield* commit(archived("a"));
					yield* commit(end("one", "a"));
					expect(yield* list.next).toMatchObject([
						{ rootId: "a", open: [{ key: key("two") }] },
					]);
					expect(list.rows.has("a")).toBe(false);
					yield* commit(end("two", "a"));
					yield* list.next;
					expect(list.held.has("a")).toBe(false);
					yield* commit(start("three", {}, "a"));
					expect(yield* list.next).toMatchObject([
						{ rootId: "a", open: [{ key: key("three") }] },
					]);
					// Unarchived while it runs, it was held all along, so nothing needs saying.
					yield* commit(unarchived("a"));
					yield* commit(start("other", {}, "b"));
					expect((yield* list.next).map(({ rootId }) => rootId)).toEqual(["b"]);
					expect(list.rows.has("a")).toBe(true);
					expect(tasks([...(list.held.get("a")?.runs.values() ?? [])])).toEqual(
						["three"],
					);
				}),
			),
	);

	it.effect("a root with nothing open goes as its row does", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				const list = yield* connect();
				yield* list.next;
				yield* commit(archived("quiet"));
				yield* list.next;
				expect([...list.held.keys()].sort()).toEqual(["a", "b"]);
			}),
		),
	);

	it.effect("a deleted root is held no longer, with a row or without", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(start("one", {}, "a"), start("two", {}, "b"));
				yield* commit(archived("b"));
				const list = yield* connect();
				yield* list.next;
				expect([...list.held.keys()].sort()).toEqual(["a", "b", "quiet"]);
				yield* commit(deleted("a"));
				yield* list.next;
				yield* commit(deleted("b"));
				yield* list.next;
				expect([...list.held.keys()]).toEqual(["quiet"]);
			}),
		),
	);

	it.effect(
		"a browser that comes back holds nothing that ended or went while it was away",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* commit(created("a"), created("b"), process("a"), process("b"));
					yield* commit(start("one", {}, "a"), start("two", {}, "b"));
					yield* commit(archived("a"), archived("b"));
					const { held, resume } = yield* Effect.scoped(
						Effect.gen(function* () {
							const list = yield* connect();
							let resume: Resume = {};
							while (list.held.size === 0) {
								const envelope = yield* list.take;
								if (envelope._tag === "snapshot")
									resume = {
										resumeFromSequence: envelope.sequence,
										resumePoint: envelope.resumePoint,
									};
							}
							return { held: list.held, resume };
						}),
					);
					expect([...held.keys()].sort()).toEqual(["a", "b"]);
					yield* commit(end("one", "a"));
					yield* commit(deleted("b"));
					// No row and nothing open is left, and it is told so, resumed or afresh.
					for (const from of [resume, {}]) {
						const back = yield* connect(from, undefined, held);
						expect(yield* back.next).toEqual([]);
						expect(back.held.size).toBe(0);
					}
				}),
			),
	);

	it.effect(
		"a list that fell behind sends what every listed root shows now",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					const bus = yield* SessionEventBusTag;
					// Each subscription loses `b`'s change, and hears of `a`'s with a gap before it.
					const list = yield* connect().pipe(
						Effect.provideService(SessionEventBusTag, {
							...bus,
							subscribeAdvances: () =>
								Effect.map(bus.subscribeAdvances(), (advances) => {
									let dropped = false;
									return Stream.filterMap(advances, (advance) => {
										if (!dropped && advance.sessionIds.includes("b")) {
											dropped = true;
											return Result.failVoid;
										}
										return Result.succeed(
											dropped ? { ...advance, dropped } : advance,
										);
									});
								}),
						}),
					);
					yield* list.next;
					yield* commit(start("lost", {}, "b"));
					yield* commit(start("one", {}, "a"));
					const open = () =>
						["a", "b"].flatMap((id) =>
							runsOf(list.held.get(id), id).map((run) => run.key.taskId),
						);
					while (open().length < 2) yield* list.take;
					expect(open()).toEqual(["one", "lost"]);
				}),
			),
	);

	it.effect("a change of projects sends every listed root again", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(start("one", {}, "a"));
				const list = yield* connect();
				yield* list.next;
				yield* Queue.offer(list.frames, frame("test-project", "another"));
				const again = yield* list.next;
				expect(again.map(({ rootId }) => rootId).sort()).toEqual([
					"a",
					"b",
					"quiet",
				]);
			}),
		),
	);
});

const shown = (held: HeldRoot | undefined) => ({
	runs: Object.fromEntries(
		runsOf(held, held?.rootId ?? "").map((run) => [runKey(run.key), run]),
	),
	statuses: held?.statuses,
});

let stories = 0;
/**
 * After every commit, a list that stayed holds what the store says of each root that has a row or
 * something open, and of no other, as a new list does. The root is archived, or taken back, before
 * those commits `moves` says.
 */
const staysCurrent = (
	commits: readonly (readonly (Told | Cut)[])[],
	moves: readonly boolean[],
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const root = `listed${++stories}`;
			const { seed: first, told, cuts } = story(root);
			yield* commit(...first);
			const list = yield* connect();
			let isArchived = false;
			for (const [n, names] of commits.entries()) {
				const isGone = commits
					.slice(0, n)
					.some((earlier) => earlier.includes("root is deleted"));
				if (moves[n] && !isGone) {
					yield* commit(isArchived ? unarchived(root) : archived(root));
					isArchived = !isArchived;
				}
				yield* commit(...names.map((name) => ({ ...told, ...cuts })[name]()));
				const sql = yield* SqlClient.SqlClient;
				const listed = yield* sql<{ id: string }>`
					SELECT session_id AS id FROM session_sidebar
					WHERE row IS NOT NULL AND session_id LIKE ${`${root}%`}`;
				const rows = new Set(listed.map(({ id }) => id));
				const sessions = yield* sql<{ id: string }>`
					SELECT id FROM sessions WHERE id LIKE ${`${root}%`}`;
				const { roots } = yield* loadRoots(
					yield* runtimeRootsOf(sessions.map(({ id }) => id)),
				);
				const now = Object.fromEntries(
					roots
						.map((facts) => ({ ...deriveRootMessage(facts), ended: [] }))
						.filter(
							({ rootId, open, statuses }) =>
								rows.has(rootId) ||
								open.length > 0 ||
								Object.values(statuses).some((word) => word !== "idle"),
						)
						.map((message) => [
							message.rootId,
							shown(applyRootMessage(undefined, message)),
						]),
				);
				const holds = (of: typeof list) =>
					Object.fromEntries(
						[...of.held]
							.filter(([id]) => id.startsWith(root))
							.map(([id, one]) => [id, shown(one)]),
					);
				const held = () => holds(list);
				while (!isDeepStrictEqual(held(), now)) {
					// Real time: a change nobody announces sends nothing to wait for.
					const sent = yield* list.take.pipe(
						Effect.timeoutOption("5 seconds"),
						TestClock.withLive,
					);
					if (sent._tag === "None") break;
				}
				const after = `after ${JSON.stringify(commits.slice(0, n + 1))}`;
				expect(held(), after).toEqual(now);
				expect(list.ended).toEqual([]);
				const afresh = yield* Effect.scoped(
					Effect.flatMap(connect(), (fresh) =>
						Effect.map(fresh.next, () => holds(fresh)),
					),
				);
				expect(afresh, `afresh ${after}`).toEqual(now);
			}
		}),
	);

describe("[hyx7k.6] a session list that stays holds what the store says", () => {
	it.effect(
		"after every commit, in any order the story arrives in",
		() =>
			inStore(
				Effect.gen(function* () {
					const context =
						yield* Effect.context<
							Effect.Services<ReturnType<typeof staysCurrent>>
						>();
					yield* Effect.promise(() =>
						fc.assert(
							fc.asyncProperty(
								deliveries,
								fc.array(fc.boolean(), { maxLength: 30 }),
								(commits, moves) =>
									Effect.runPromiseWith(context)(staysCurrent(commits, moves)),
							),
							{ numRuns: 60, endOnFailure: true },
						),
					);
				}),
			),
		120_000,
	);
});
