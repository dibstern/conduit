// Head moves with files, through planFiles, filesAt and restoreFiles against real SQLite and a
// stubbed Folder Timeline. How they could fail:
// 1. without a Folder Timeline a move with files goes ahead instead of refusing not_available;
// 2. a folder goes to the wrong checkpoint: a joining run's start, a leaving run's end, a leaving
//    run other than the oldest, or a joining run other than the one nearest the target;
// 3. a start checkpoint is dated by its capture, not its run's start, so a later refusal is missed;
// 4. an undo restores something other than its Restore Receipts, or refuses an undo naming no move;
// 5. a folder whose checkpoint or receipt is gone is planned with no tree instead of refused;
// 6. a pruned folder, a later capture or restore by another session, or another session that may
//    still act there is not refused, or names the wrong session or running state;
// 7. an Open session that never ran in the folder refuses the move;
// 8. a plan or restore refusal loses its reason, directory or paths, or a journal error is swallowed.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { FilesRefused } from "../../../../src/lib/contracts/limit-recovery.js";
import {
	FolderRestoreRefused,
	FolderTimeline,
	FolderTimelineError,
} from "../../../../src/lib/domain/daemon/Services/folder-timeline.js";
import {
	filesAt,
	planFiles,
	restoreFiles,
} from "../../../../src/lib/domain/project-services/Services/head-move-files.js";
import { EventStoreEffectTag } from "../../../../src/lib/persistence/effect/event-store-effect.js";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../../src/lib/persistence/effect/projection-runner-effect.js";
import {
	type CanonicalEvent,
	canonicalEvent,
} from "../../../../src/lib/persistence/events.js";
import { makeSessionCreatedEvent } from "../../../helpers/persistence-factories.js";

type Timeline = FolderTimeline["Service"];

const unused = () => Effect.die("unused by head moves");
const timeline = (overrides: Partial<Timeline> = {}): Timeline => ({
	snapshot: unused,
	git: unused,
	folderGit: unused,
	collect: unused,
	runStarted: unused,
	runJoined: unused,
	runEnded: unused,
	recover: unused,
	settled: unused,
	sessionStore: () => "",
	checkpoint: (_sessionId, runId) =>
		Effect.succeed({
			store: "store",
			prefix: "",
			start: `${runId}:start`,
			end: `${runId}:end`,
		}),
	runsIn: () => Effect.succeed([]),
	plan: (directory, to) =>
		Effect.succeed({
			from: `now:${directory}`,
			key: `key:${to}`,
			changes: [{ path: "a.txt", change: "modified" }],
		}),
	restore: (move) => Effect.andThen(move.guard, move.journal),
	materialize: unused,
	receipt: (_sessionId, moveId, directory) =>
		Effect.succeed({
			store: "store",
			before: `${moveId}:before:${directory}`,
			target: "target",
		}),
	recoverRestores: unused,
	storeBytes: unused,
	diskUse: Effect.die("unused by head moves"),
	evict: unused,
	forget: unused,
	...overrides,
});

/** Runs against a fresh store, as a daemon without a Folder Timeline. */
const inStore = <A, E>(effect: Effect.Effect<A, E, PersistenceEffectContext>) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "head-move-files-"))),
		(dir) =>
			effect.pipe(
				Effect.provide(
					makePersistenceEffectLayer(join(dir, "events.db"), "test-project"),
				),
			),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);

const withStore = <A, E>(
	effect: Effect.Effect<A, E, PersistenceEffectContext | FolderTimeline>,
	service: Timeline = timeline(),
) => inStore(effect.pipe(Effect.provideService(FolderTimeline, service)));

/** Projects the events, as a session's turn writes them. */
const project = (events: readonly CanonicalEvent[]) =>
	Effect.gen(function* () {
		const store = yield* EventStoreEffectTag;
		const runner = yield* ProjectionRunnerEffectTag;
		yield* runner.recover();
		for (const event of events)
			yield* runner.projectEvent(yield* store.append(event));
	});

/** Appends one event without projecting it; returns its sequence. */
const append = (event: CanonicalEvent) =>
	Effect.gen(function* () {
		const store = yield* EventStoreEffectTag;
		return (yield* store.append(event)).sequence;
	});

const started = (sessionId: string, runId: string) =>
	append(
		canonicalEvent(
			"run.started",
			sessionId,
			{ inputId: `${runId}:input`, requestedRunId: runId },
			{ metadata: { runId } },
		),
	);
const captured = (
	sessionId: string,
	runId: string,
	...directories: readonly string[]
) =>
	append(
		canonicalEvent("run.changes_captured", sessionId, {
			runId,
			folders: directories.map((directory) => ({
				directory,
				gap: "failed" as const,
				message: "",
			})),
		}),
	);
const moveStarted = (
	sessionId: string,
	moveId: string,
	files?: readonly string[],
) =>
	append(
		canonicalEvent("head.move_started", sessionId, {
			moveId,
			kind: "rewind",
			...(files === undefined ? {} : { files: [...files] }),
		}),
	);
const evicted = (sessionId: string) =>
	append(
		canonicalEvent("folder_timeline.evicted", sessionId, {
			sessionId,
			reason: "settled",
		}),
	);

/** s1's history: a <- b <- d and a <- c, each node its own run. */
const seed = Effect.gen(function* () {
	yield* project([
		makeSessionCreatedEvent("s1"),
		makeSessionCreatedEvent("s2", { title: "Other", provider: "claude" }),
	]);
	const sql = yield* SqlClient.SqlClient;
	for (const [node, parent] of [
		["a", null],
		["b", "a"],
		["c", "a"],
		["d", "b"],
	] as const)
		yield* sql`INSERT INTO history_nodes (session_id, id, parent_id, run_id, available, created_at)
			VALUES ('s1', ${node}, ${parent}, ${`r${node}`}, 1, 0)`;
});

/** Session s2's run r1 started and still running, so its ledger is Open and may act. */
const s2Running = project([
	canonicalEvent(
		"input.admitted",
		"s2",
		{
			sessionId: "s2",
			inputId: "u1",
			delivery: "queue",
			request: { text: "hi", images: [] },
		},
		{ provider: "claude" },
	),
	canonicalEvent(
		"input.sent",
		"s2",
		{ sessionId: "s2", inputId: "u1" },
		{ provider: "claude" },
	),
	canonicalEvent(
		"run.requested",
		"s2",
		{ runId: "s2r1", inputId: "u1" },
		{ provider: "claude", metadata: { runId: "s2r1" } },
	),
	canonicalEvent(
		"run.started",
		"s2",
		{ inputId: "u1", requestedRunId: "s2r1" },
		{ provider: "claude", metadata: { runId: "s2r1" } },
	),
]);

const refusal = <A, R>(effect: Effect.Effect<A, unknown, R>) =>
	Effect.flip(effect).pipe(
		Effect.map((error) =>
			error instanceof FilesRefused
				? (({ _tag, ...refused }) => refused)({ ...error })
				: { unexpected: error },
		),
	);

describe("planFiles", () => {
	it.effect("refuses not_available without a Folder Timeline", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				expect(yield* refusal(planFiles("s1", "b", "c", undefined))).toEqual({
					sessionId: "s1",
					reason: "not_available",
				});
			}),
		),
	);

	it.effect("plans nothing when the head does not move", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				yield* captured("s1", "rb", "/f1");
				expect(yield* planFiles("s1", "b", "b", undefined)).toEqual([]);
			}),
		),
	);

	it.effect(
		"sends a folder to the nearest joining run's end, else the oldest leaving run's start",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* seed;
					yield* started("s1", "ra");
					yield* captured("s1", "ra", "/f1");
					const bStart = yield* started("s1", "rb");
					yield* captured("s1", "rb", "/f1", "/f2", "/f4");
					const cFirst = yield* captured("s1", "rc", "/f9");
					// Run rd never journalled its start, so its start checkpoint is as old as the store.
					yield* captured("s1", "rd", "/f2", "/f3");
					const cEnd = yield* captured("s1", "rc", "/f1");
					// Head d -> target c: c joins; d then b leave, oldest first.
					expect(yield* planFiles("s1", "d", "c", undefined)).toEqual([
						{
							directory: "/f9",
							from: "now:/f9",
							to: "rc:end",
							sequence: cFirst,
							key: "key:rc:end",
							changes: [{ path: "a.txt", change: "modified" }],
						},
						{
							directory: "/f1",
							from: "now:/f1",
							to: "rc:end",
							sequence: cEnd,
							key: "key:rc:end",
							changes: [{ path: "a.txt", change: "modified" }],
						},
						{
							directory: "/f2",
							from: "now:/f2",
							to: "rb:start",
							sequence: bStart,
							key: "key:rb:start",
							changes: [{ path: "a.txt", change: "modified" }],
						},
						{
							directory: "/f4",
							from: "now:/f4",
							to: "rb:start",
							sequence: bStart,
							key: "key:rb:start",
							changes: [{ path: "a.txt", change: "modified" }],
						},
						{
							directory: "/f3",
							from: "now:/f3",
							to: "rd:start",
							sequence: 0,
							key: "key:rd:start",
							changes: [{ path: "a.txt", change: "modified" }],
						},
					]);
				}),
			),
	);

	it.effect("refuses not_available for a folder whose checkpoint is gone", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				yield* captured("s1", "rc", "/f1");
				expect(yield* refusal(planFiles("s1", "b", "c", undefined))).toEqual({
					sessionId: "s1",
					reason: "not_available",
					directory: "/f1",
				});
			}),
			timeline({
				checkpoint: () =>
					Effect.fail(
						new FolderTimelineError({ reason: "failed", message: "gone" }),
					),
			}),
		),
	);

	it.effect("an undo restores what the undone move's receipts hold", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				const sequence = yield* moveStarted("s1", "m1", ["/f1", "/f2"]);
				expect(
					(yield* planFiles("s1", "c", "b", "m1")).map(
						({ directory, to, sequence }) => ({ directory, to, sequence }),
					),
				).toEqual([
					{ directory: "/f1", to: "m1:before:/f1", sequence },
					{ directory: "/f2", to: "m1:before:/f2", sequence },
				]);
			}),
		),
	);

	it.effect(
		"an undo of a move with no files, or no such move, plans nothing",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* seed;
					yield* captured("s1", "rb", "/f1");
					yield* moveStarted("s1", "m1");
					expect(yield* planFiles("s1", "c", "b", "m1")).toEqual([]);
					expect(yield* planFiles("s1", "c", "b", "missing")).toEqual([]);
				}),
			),
	);

	it.effect("an undo whose receipt is gone refuses not_available", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				yield* moveStarted("s1", "m1", ["/f1"]);
				expect(yield* refusal(planFiles("s1", "c", "b", "m1"))).toEqual({
					sessionId: "s1",
					reason: "not_available",
					directory: "/f1",
				});
			}),
			timeline({
				receipt: () =>
					Effect.fail(
						new FolderTimelineError({ reason: "failed", message: "gone" }),
					),
			}),
		),
	);

	it.effect(
		"refuses pruned when the session's captures were evicted since",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* seed;
					yield* captured("s1", "rc", "/f1");
					yield* evicted("s1");
					expect(yield* refusal(planFiles("s1", "b", "c", undefined))).toEqual({
						sessionId: "s1",
						reason: "pruned",
						directory: "/f1",
					});
				}),
			),
	);

	it.effect(
		"refuses other_session for another session's later capture in the folder",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* seed;
					yield* captured("s1", "rc", "/f1");
					yield* captured("s2", "x", "/elsewhere");
					yield* captured("s2", "x", "/f1");
					expect(yield* refusal(planFiles("s1", "b", "c", undefined))).toEqual({
						sessionId: "s1",
						reason: "other_session",
						directory: "/f1",
						other: { sessionId: "s2", title: "Other", running: false },
					});
				}),
			),
	);

	it.effect(
		"refuses other_session, with no title, for an unknown session's later restore",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* seed;
					yield* captured("s1", "rc", "/f1");
					yield* moveStarted("ghost", "m9", ["/f1"]);
					expect(yield* refusal(planFiles("s1", "b", "c", undefined))).toEqual({
						sessionId: "s1",
						reason: "other_session",
						directory: "/f1",
						other: { sessionId: "ghost", title: "", running: false },
					});
				}),
			),
	);

	it.effect("ignores the session's own later captures and restores", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				yield* captured("s1", "rc", "/f1");
				yield* captured("s1", "rb", "/f1");
				yield* moveStarted("s1", "m1", ["/f1"]);
				expect(yield* planFiles("s1", "b", "c", undefined)).toHaveLength(1);
			}),
		),
	);

	it.effect(
		"refuses other_session running for an Open session that ran in the folder before",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* seed;
					yield* captured("s2", "x", "/f1");
					yield* s2Running;
					yield* captured("s1", "rc", "/f1");
					expect(yield* refusal(planFiles("s1", "b", "c", undefined))).toEqual({
						sessionId: "s1",
						reason: "other_session",
						directory: "/f1",
						other: { sessionId: "s2", title: "Other", running: true },
					});
				}),
			),
	);

	it.effect(
		"refuses other_session running for an Open session with a run in the folder now",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* seed;
					yield* s2Running;
					yield* captured("s1", "rc", "/f1");
					expect(
						yield* refusal(planFiles("s1", "b", "c", undefined)),
					).toMatchObject({
						other: { sessionId: "s2", title: "Other", running: true },
					});
				}),
				timeline({
					runsIn: () => Effect.succeed([{ sessionId: "s2", runId: "s2r1" }]),
				}),
			),
	);

	it.effect("passes an Open session that never ran in the folder", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				yield* s2Running;
				yield* captured("s2", "x", "/elsewhere");
				yield* captured("s1", "rc", "/f1");
				expect(yield* planFiles("s1", "b", "c", undefined)).toHaveLength(1);
			}),
		),
	);

	it.effect(
		"maps a plan refusal to its reason, and any other plan failure to failed",
		() =>
			Effect.gen(function* () {
				const refusedBy = (error: FolderRestoreRefused | FolderTimelineError) =>
					withStore(
						Effect.gen(function* () {
							yield* seed;
							yield* captured("s1", "rc", "/f1");
							return yield* refusal(planFiles("s1", "b", "c", undefined));
						}),
						timeline({ plan: () => Effect.fail(error) }),
					);
				expect(
					yield* refusedBy(
						new FolderRestoreRefused({
							reason: "folder_missing",
							directory: "/f1",
							paths: [],
						}),
					),
				).toEqual({
					sessionId: "s1",
					reason: "folder_missing",
					directory: "/f1",
				});
				expect(
					yield* refusedBy(
						new FolderTimelineError({ reason: "timeout", message: "slow" }),
					),
				).toEqual({ sessionId: "s1", reason: "failed", directory: "/f1" });
			}),
	);
});

describe("filesAt", () => {
	it.effect("refuses not_available without a Folder Timeline", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				expect(yield* refusal(filesAt("s1", "c"))).toEqual({
					sessionId: "s1",
					reason: "not_available",
				});
			}),
		),
	);

	it.effect(
		"gives each folder the end of the nearest run on the path that captured it",
		() =>
			withStore(
				Effect.gen(function* () {
					yield* seed;
					yield* captured("s1", "ra", "/f1", "/f2");
					yield* captured("s1", "rb", "/f1");
					// Another session in the folder does not refuse a fork.
					yield* captured("s2", "x", "/f1");
					expect(yield* filesAt("s1", "d")).toEqual([
						{ directory: "/f1", to: "rb:end" },
						{ directory: "/f2", to: "ra:end" },
					]);
					expect(yield* filesAt("s1", null)).toEqual([]);
				}),
			),
	);

	it.effect("refuses pruned after an eviction", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				yield* captured("s1", "ra", "/f1");
				yield* evicted("s1");
				expect(yield* refusal(filesAt("s1", "a"))).toEqual({
					sessionId: "s1",
					reason: "pruned",
					directory: "/f1",
				});
			}),
		),
	);

	it.effect("refuses not_available for a folder whose checkpoint is gone", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				yield* captured("s1", "ra", "/f1");
				expect(yield* refusal(filesAt("s1", "a"))).toEqual({
					sessionId: "s1",
					reason: "not_available",
					directory: "/f1",
				});
			}),
			timeline({ checkpoint: () => Effect.succeed(undefined) }),
		),
	);
});

describe("restoreFiles", () => {
	const folder = (sequence: number) => ({
		directory: "/f1",
		from: "now",
		to: "rc:end",
		sequence,
		key: "key",
		changes: [],
	});

	it.effect("refuses not_available without a Folder Timeline", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				expect(
					yield* refusal(restoreFiles("s1", "m1", [], Effect.void)),
				).toEqual({ sessionId: "s1", reason: "not_available" });
			}),
		),
	);

	it.effect("journals the move after the guard passes", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				const sequence = yield* captured("s1", "rc", "/f1");
				expect(
					yield* restoreFiles(
						"s1",
						"m1",
						[folder(sequence)],
						Effect.succeed("journalled"),
					),
				).toBe("journalled");
			}),
		),
	);

	it.effect("the guard refuses what the plan would have refused", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				const sequence = yield* captured("s1", "rc", "/f1");
				yield* captured("s2", "x", "/f1");
				expect(
					yield* refusal(
						restoreFiles(
							"s1",
							"m1",
							[folder(sequence)],
							Effect.succeed("journalled"),
						),
					),
				).toMatchObject({ reason: "other_session", directory: "/f1" });
			}),
		),
	);

	it.effect("keeps a restore refusal's reason, folder and paths", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				expect(
					yield* refusal(restoreFiles("s1", "m1", [], Effect.void)),
				).toEqual({
					sessionId: "s1",
					reason: "changed",
					directory: "/f1",
					paths: ["a.txt"],
				});
			}),
			timeline({
				restore: () =>
					Effect.fail(
						new FolderRestoreRefused({
							reason: "changed",
							directory: "/f1",
							paths: ["a.txt"],
						}),
					),
			}),
		),
	);

	it.effect("maps a timeline failure to failed", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				expect(
					yield* refusal(restoreFiles("s1", "m1", [], Effect.void)),
				).toEqual({ sessionId: "s1", reason: "failed" });
			}),
			timeline({
				restore: () =>
					Effect.fail(
						new FolderTimelineError({ reason: "failed", message: "boom" }),
					),
			}),
		),
	);

	it.effect("passes the journal's own failure through", () =>
		withStore(
			Effect.gen(function* () {
				yield* seed;
				expect(
					yield* Effect.flip(
						restoreFiles("s1", "m1", [], Effect.fail("journal failed")),
					),
				).toBe("journal failed");
			}),
		),
	);
});
