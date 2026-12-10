// Failure modes of the folder timeline at its store seam, with real git: a
// capture misses an edit, a delete or an add, or diffs outside the folder; a
// kept checkpoint loses blobs the user's history dropped; a retried start takes
// a second checkpoint; two concurrent snapshots of a folder each run git; a
// second session in the folder is not flagged; a joined run records; a folder outside any
// repository blocks the run instead of recording a gap; forget or evict leave
// bytes behind, or evict ignores a declined append. A restore writes over a
// path changed since the plan, writes into a missing folder, keeps its writes
// or receipt after the journal fails, or recovery keeps an unjournalled move.
// After a restart an ended run is lost, a running run is not live again, or a
// done run keeps its pins.

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunChangesCaptured } from "../../../src/lib/contracts/stored-event.js";
import { makeFolderTimeline } from "../../../src/lib/domain/daemon/Layers/folder-timeline-layer.js";
import { SubprocessLive } from "../../../src/lib/domain/daemon/Layers/subprocess-layer.js";
import { Subprocess } from "../../../src/lib/domain/daemon/Services/subprocess.js";

type Timeline = Effect.Success<ReturnType<typeof makeFolderTimeline>>;
type Recorded = { sessionId: string; capture: RunChangesCaptured };

let root = "";

beforeEach(() => {
	for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"])
		vi.stubEnv(key, undefined);
	root = realpathSync(mkdtempSync(join(tmpdir(), "folder-timeline-")));
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

const git = (directory: string, ...args: string[]) =>
	execFileSync("git", ["-C", directory, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
const commitAll = (repo: string, message: string) =>
	git(
		repo,
		"-c",
		"user.name=Timeline test",
		"-c",
		"user.email=timeline@example.test",
		"commit",
		"-qam",
		message,
	);

/** Rewrites the repository to one fresh commit and prunes every object its old history held. */
const dropHistory = (repo: string) => {
	git(repo, "checkout", "-q", "--orphan", "fresh");
	git(repo, "add", "-A");
	commitAll(repo, "Fresh");
	git(repo, "branch", "-q", "-D", "main");
	git(repo, "reflog", "expire", "--expire=now", "--all");
	git(repo, "gc", "-q", "--prune=now");
};

const hasObject = (repo: string, id: string) => {
	try {
		git(repo, "cat-file", "-e", id);
		return true;
	} catch {
		return false;
	}
};

function repository(files: Record<string, string>) {
	const repo = join(root, "app");
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(repo, path, ".."), { recursive: true });
		writeFileSync(join(repo, path), text);
	}
	git(repo, "init", "-q", "-b", "main");
	git(repo, "add", ".");
	commitAll(repo, "Initial");
	return repo;
}

/** Runs `body` against a timeline over the test's config dir, then closes it. `ran` holds the args of each command the timeline ran. */
const withTimeline = <A, E>(
	body: (
		timeline: Timeline,
		ran: readonly (readonly string[])[],
	) => Effect.Effect<A, E>,
) => {
	const ran: string[][] = [];
	return Effect.runPromise(
		Effect.gen(function* () {
			const live = yield* Subprocess;
			const timeline = yield* makeFolderTimeline(join(root, "config")).pipe(
				Effect.provideService(Subprocess, {
					...live,
					run: (command, args, options) =>
						Effect.suspend(() => {
							ran.push([...args]);
							return live.run(command, args, options);
						}),
				}),
			);
			return yield* body(timeline, ran);
		}).pipe(Effect.scoped, Effect.provide(SubprocessLive)),
	);
};

const recorder = () => {
	const recorded: Recorded[] = [];
	const record = (sessionId: string, capture: RunChangesCaptured) =>
		Effect.sync(() => {
			recorded.push({ sessionId, capture });
		});
	return { recorded, record };
};

const changedPaths = (capture: RunChangesCaptured) =>
	capture.folders.map((folder) =>
		"changes" in folder
			? folder.changes.map(({ path, insertions, deletions }) => ({
					path,
					insertions,
					deletions,
				}))
			: folder,
	);

describe("folder timeline layer", () => {
	it("captures a run's changes in its folder, keeps its checkpoint, and forget drops them", async () => {
		const app = repository({
			"src/edit.txt": "one\n",
			"src/gone.txt": "bye\n",
			"outside.txt": "outside\n",
		});
		const folder = join(app, "src");
		const { recorded, record } = recorder();

		const result = await withTimeline((timeline) =>
			Effect.gen(function* () {
				yield* timeline.runStarted({
					sessionId: "s1",
					runId: "r1",
					directories: [folder],
				});
				writeFileSync(join(folder, "edit.txt"), "one\ntwo\n");
				// A retried send keeps its first checkpoint, so the edit before it is captured.
				yield* timeline.runStarted({
					sessionId: "s1",
					runId: "r1",
					directories: [folder],
				});
				const during = yield* timeline.runsIn(folder);
				rmSync(join(folder, "gone.txt"));
				writeFileSync(join(folder, "new.txt"), "new\n");
				writeFileSync(join(app, "outside.txt"), "changed\n");
				// The user's history moves on, so the start's blobs leave HEAD's tree.
				commitAll(app, "Moved on");
				yield* timeline.runEnded("r1", record);
				yield* timeline.settled("r1");
				const checkpoint = yield* timeline.checkpoint("s1", "r1", folder);
				const scoped = yield* timeline.snapshot(folder, ["edit.txt"]);
				const kept = yield* timeline.storeBytes("s1");
				const disk = yield* timeline.diskUse;
				yield* timeline.collect(0);
				// The start's blobs survive the user's repository dropping them.
				const start = checkpoint?.start ?? "";
				const store = checkpoint?.store ?? "";
				const goneBlob = (yield* timeline.git(store, [
					"rev-parse",
					`${start}:src/gone.txt`,
				])).stdout.trim();
				dropHistory(app);
				const repoHasStartBlob = hasObject(app, goneBlob);
				const startFile = (yield* timeline.git(store, [
					"cat-file",
					"blob",
					`${start}:src/gone.txt`,
				])).stdout;
				// Forgetting drops the session's live runs too.
				yield* timeline.runStarted({
					sessionId: "s1",
					runId: "r2",
					directories: [folder],
				});
				yield* timeline.forget("s1");
				yield* timeline.settled("r2");
				return {
					during,
					after: yield* timeline.runsIn(folder),
					checkpoint,
					repoHasStartBlob,
					startFile,
					scoped,
					kept,
					disk,
					forgotten: yield* timeline.storeBytes("s1"),
					checkpointAfter: yield* timeline.checkpoint("s1", "r1", folder),
				};
			}),
		);

		expect(result.during).toEqual([{ sessionId: "s1", runId: "r1" }]);
		expect(result.after).toEqual([]);
		expect(recorded.map(({ sessionId }) => sessionId)).toEqual(["s1"]);
		const [{ capture }] = recorded as [(typeof recorded)[number]];
		expect(changedPaths(capture)).toEqual([
			[
				{ path: "edit.txt", insertions: 1, deletions: 0 },
				{ path: "gone.txt", insertions: 0, deletions: 1 },
				{ path: "new.txt", insertions: 1, deletions: 0 },
			],
		]);
		expect(capture.folders[0]).toMatchObject({ shared: false });
		expect(result.checkpoint).toMatchObject({ prefix: "src/" });
		expect(result.checkpoint?.start).not.toBe(result.checkpoint?.end);
		expect(result.repoHasStartBlob).toBe(false);
		expect(result.startFile).toBe("bye\n");
		expect(result.scoped.prefix).toBe("src/");
		expect(result.kept).toBeGreaterThan(0);
		expect(result.disk).toBeGreaterThan(0);
		expect(result.forgotten).toBe(0);
		expect(result.checkpointAfter).toBeUndefined();
	});

	it("runs one snapshot for two concurrent snapshots of a folder", async () => {
		const app = repository({ "a.txt": "a\n" });

		const counts = await withTimeline((timeline, ran) =>
			Effect.gen(function* () {
				const commandsFor = <A, E>(effect: Effect.Effect<A, E>) =>
					Effect.gen(function* () {
						const before = ran.length;
						yield* effect;
						return ran.length - before;
					});
				// The first snapshot also creates the store, so count from the second.
				yield* timeline.snapshot(app);
				return {
					one: yield* commandsFor(timeline.snapshot(app)),
					concurrent: yield* commandsFor(
						Effect.all([timeline.snapshot(app), timeline.snapshot(app)], {
							concurrency: "unbounded",
						}),
					),
					sequential: yield* commandsFor(
						Effect.all([timeline.snapshot(app), timeline.snapshot(app)]),
					),
				};
			}),
		);

		expect(counts.one).toBeGreaterThan(0);
		expect(counts.concurrent).toBe(counts.one);
		expect(counts.sequential).toBe(2 * counts.one);
	});

	it("flags a folder two sessions run in, records nothing for a joined run, and a gap outside any repository", async () => {
		const app = repository({ "a.txt": "a\n" });
		const outside = join(root, "plain");
		mkdirSync(outside);
		const { recorded, record } = recorder();

		await withTimeline((timeline) =>
			Effect.gen(function* () {
				yield* timeline.runStarted({
					sessionId: "s1",
					runId: "r1",
					directories: [app, outside],
				});
				yield* timeline.runStarted({
					sessionId: "s2",
					runId: "r2",
					directories: [app],
				});
				yield* timeline.runStarted({
					sessionId: "s2",
					runId: "r3",
					directories: [app],
				});
				yield* timeline.runJoined("r3");
				writeFileSync(join(app, "a.txt"), "b\n");
				yield* timeline.runEnded("r1", record);
				yield* timeline.runEnded("r3", record);
				yield* timeline.runEnded("missing", record);
			}),
		);

		expect(recorded).toHaveLength(1);
		const [inRepo, gap] = recorded[0]?.capture.folders ?? [];
		expect(inRepo).toMatchObject({ directory: app, shared: true });
		expect(gap).toMatchObject({ directory: outside, gap: "failed" });
	});

	it("plans, restores, materializes and keeps a receipt; refuses a missing folder or a changed path", async () => {
		const app = repository({ "keep.txt": "keep\n", "edit.txt": "one\n" });

		const result = await withTimeline((timeline) =>
			Effect.gen(function* () {
				const before = yield* timeline.snapshot(app);
				writeFileSync(join(app, "edit.txt"), "two\n");
				writeFileSync(join(app, "added.txt"), "added\n");
				mkdirSync(join(app, "nested", "deep"), { recursive: true });
				writeFileSync(join(app, "nested", "deep", "only.txt"), "only\n");
				rmSync(join(app, "keep.txt"));
				const plan = yield* timeline.plan(app, before.worktree);
				const missing = yield* Effect.flip(
					timeline.plan(join(root, "nowhere"), before.worktree),
				);
				const restored = yield* timeline.restore({
					sessionId: "s1",
					moveId: "m1",
					folders: [{ directory: app, from: plan.from, to: before.worktree }],
					guard: Effect.void,
					journal: Effect.succeed("journalled"),
				});
				const receipt = yield* timeline.receipt("s1", "m1", app);
				const files = {
					edit: readFileSync(join(app, "edit.txt"), "utf8"),
					keep: existsSync(join(app, "keep.txt")),
					added: existsSync(join(app, "added.txt")),
					// Deleting the only file in a folder removes the emptied folders too.
					nested: existsSync(join(app, "nested")),
				};
				// A path that changed since the plan refuses the move.
				const stale = yield* timeline.snapshot(app);
				writeFileSync(join(app, "edit.txt"), "three\n");
				const changed = yield* Effect.flip(
					timeline.restore({
						sessionId: "s1",
						moveId: "m2",
						folders: [{ directory: app, from: stale.worktree, to: plan.from }],
						guard: Effect.void,
						journal: Effect.void,
					}),
				);
				const gone = yield* Effect.flip(
					timeline.restore({
						sessionId: "s1",
						moveId: "m3",
						folders: [
							{
								directory: join(root, "nowhere"),
								from: stale.worktree,
								to: plan.from,
							},
						],
						guard: Effect.void,
						journal: Effect.void,
					}),
				);
				const written = yield* timeline.materialize(app, plan.from);
				return {
					plan,
					missing,
					restored,
					receipt,
					files,
					changed,
					gone,
					written,
				};
			}),
		);

		expect(
			Object.fromEntries(
				result.plan.changes.map(({ path, change }) => [path, change]),
			),
		).toEqual({
			"added.txt": "deleted",
			"edit.txt": "modified",
			"keep.txt": "added",
			"nested/deep/only.txt": "deleted",
		});
		expect(result.plan.key).toMatch(/^[0-9a-f]{64}$/);
		expect(result.missing).toMatchObject({ reason: "folder_missing" });
		expect(result.restored).toBe("journalled");
		expect(result.receipt).toMatchObject({ target: expect.any(String) });
		expect(result.files).toEqual({
			edit: "one\n",
			keep: true,
			added: false,
			nested: false,
		});
		expect(result.changed).toMatchObject({
			reason: "changed",
			paths: ["edit.txt"],
		});
		expect(result.gone).toMatchObject({ reason: "folder_missing" });
		expect(result.written).toBe(result.plan.from);
		expect(readFileSync(join(app, "edit.txt"), "utf8")).toBe("two\n");
	});

	it("rolls a restore back when its journal fails, and recovery puts back an unjournalled one", async () => {
		const app = repository({ "edit.txt": "one\n" });

		const result = await withTimeline((timeline) =>
			Effect.gen(function* () {
				const before = yield* timeline.snapshot(app);
				writeFileSync(join(app, "edit.txt"), "two\n");
				const now = yield* timeline.snapshot(app);
				const move = (moveId: string, journal: Effect.Effect<void, string>) =>
					timeline.restore({
						sessionId: "s1",
						moveId,
						folders: [
							{ directory: app, from: now.worktree, to: before.worktree },
						],
						guard: Effect.void,
						journal,
					});
				const failed = yield* Effect.flip(
					move("m1", Effect.fail("no journal")),
				);
				const afterFailure = readFileSync(join(app, "edit.txt"), "utf8");
				const failedReceipt = yield* timeline.receipt("s1", "m1", app);
				// A crash mid-apply: the journal never runs, so the receipt stays.
				const reached = yield* Deferred.make<void>();
				const crashed = yield* move(
					"m2",
					Deferred.succeed(reached, undefined).pipe(
						Effect.andThen(Effect.never),
					),
				).pipe(Effect.forkChild);
				yield* Deferred.await(reached);
				yield* Fiber.interrupt(crashed);
				const midway = readFileSync(join(app, "edit.txt"), "utf8");
				yield* timeline.recoverRestores(() => Effect.succeed(false));
				return {
					failed,
					afterFailure,
					failedReceipt,
					midway,
					recovered: readFileSync(join(app, "edit.txt"), "utf8"),
					receipt: yield* timeline.receipt("s1", "m2", app),
				};
			}),
		);

		expect(result.failed).toBe("no journal");
		expect(result.afterFailure).toBe("two\n");
		expect(result.failedReceipt).toBeUndefined();
		expect(result.midway).toBe("one\n");
		expect(result.recovered).toBe("two\n");
		expect(result.receipt).toBeUndefined();
	});

	it("after a restart captures an ended run, revives a running one and unpins a done one", async () => {
		const app = repository({ "a.txt": "a\n" });
		const reached = await withTimeline((timeline) =>
			Effect.gen(function* () {
				for (const runId of ["ended", "lost", "running", "done"])
					yield* timeline.runStarted({
						sessionId: `s-${runId}`,
						runId,
						directories: [app],
					});
				writeFileSync(join(app, "a.txt"), "b\n");
				// The daemon stops while "ended" records, after its end checkpoint.
				const recording = yield* Deferred.make<void>();
				const ending = yield* timeline
					.runEnded("ended", () =>
						Deferred.succeed(recording, undefined).pipe(
							Effect.andThen(Effect.never),
						),
					)
					.pipe(Effect.forkChild);
				yield* Deferred.await(recording);
				yield* Fiber.interrupt(ending);
				return true;
			}),
		);
		const { recorded, record } = recorder();
		const fates = {
			ended: "ended",
			lost: "ended",
			running: "running",
			done: "done",
		} as const;

		const live = await withTimeline((timeline) =>
			Effect.gen(function* () {
				yield* timeline.recover(
					(_sessionId, runId) =>
						Effect.succeed(fates[runId as keyof typeof fates]),
					record,
				);
				yield* timeline.settled("ended");
				yield* timeline.settled("lost");
				const { store } = yield* timeline.snapshot(app);
				return {
					runs: yield* timeline.runsIn(app),
					pins: (yield* timeline.git(store, [
						"for-each-ref",
						"--format=%(refname)",
						"refs/conduit/runs/",
					])).stdout.trim(),
				};
			}),
		);

		expect(reached).toBe(true);
		expect(live.runs).toEqual([{ sessionId: "s-running", runId: "running" }]);
		expect(live.pins).toBe("refs/conduit/runs/running/0");
		const byRun = Object.fromEntries(
			recorded.map(({ capture }) => [capture.runId, changedPaths(capture)]),
		);
		expect(byRun["ended"]).toEqual([
			[{ path: "a.txt", insertions: 1, deletions: 1 }],
		]);
		expect(byRun["lost"]).toEqual([
			{
				directory: app,
				gap: "failed",
				message: "The daemon restarted before the run's end checkpoint",
			},
		]);
		expect(Object.keys(byRun).sort()).toEqual(["ended", "lost"]);
	});

	it("evicts a session's captures only when the append is accepted", async () => {
		const app = repository({ "a.txt": "a\n" });
		const { record } = recorder();

		const result = await withTimeline((timeline) =>
			Effect.gen(function* () {
				yield* timeline.runStarted({
					sessionId: "s1",
					runId: "r1",
					directories: [app],
				});
				writeFileSync(join(app, "a.txt"), "b\n");
				yield* timeline.runEnded("r1", record);
				const declined = yield* timeline.evict("s1", Effect.succeed(false));
				const keptAfterDecline = yield* timeline.storeBytes("s1");
				const evicted = yield* timeline.evict("s1", Effect.succeed(true));
				return {
					declined,
					keptAfterDecline,
					evicted,
					storeGone: !existsSync(timeline.sessionStore("s1")),
					after: yield* timeline.storeBytes("s1"),
				};
			}),
		);

		expect(result).toEqual({
			declined: false,
			keptAfterDecline: expect.any(Number),
			evicted: true,
			storeGone: true,
			after: 0,
		});
		expect(result.keptAfterDecline).toBeGreaterThan(0);
	});
});
