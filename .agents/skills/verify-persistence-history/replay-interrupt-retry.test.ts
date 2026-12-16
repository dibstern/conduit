// Replay of Interrupt.cfg's RecoveredFilesMatchHead path against the real FolderTimeline.
// Copy to test/unit/, run it in the unit project with NODE_ENV=test, then delete the copy.
// At sync commit 13b0d1633 it FAILS: the restart puts the pre-move files back under a journalled move.
// Fiber.interrupt stands for RpcServer interrupting CommitHeadMove when the browser disconnects.
import { execFileSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber, Layer, Stream } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FolderTimeline } from "../../src/lib/domain/daemon/Services/folder-timeline.js";
import {
	type SessionDiff,
	SessionDiffLive,
} from "../../src/lib/domain/daemon/Services/session-diff.js";
import { SessionGit } from "../../src/lib/domain/daemon/Services/session-git.js";

let root = "";
beforeEach(() => {
	for (const key of [
		"GIT_DIR",
		"GIT_INDEX_FILE",
		"GIT_WORK_TREE",
		"GIT_COMMON_DIR",
	])
		vi.stubEnv(key, undefined);
	root = realpathSync(mkdtempSync(join(tmpdir(), "vph-replay-")));
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

const git = (directory: string, ...args: string[]) =>
	execFileSync("git", ["-C", directory, ...args], { encoding: "utf8" }).trim();

const run = <A, E>(
	program: Effect.Effect<A, E, SessionDiff | FolderTimeline>,
) =>
	Effect.runPromise(
		program.pipe(
			Effect.provide(
				SessionDiffLive(join(root, "config")).pipe(
					Layer.provide(
						Layer.succeed(SessionGit, {
							read: () => Effect.succeed(undefined),
							changes: Stream.never,
							invalidate: () => Effect.void,
						}),
					),
				),
			),
		),
	);

const listing = (directory: string) =>
	readdirSync(directory, { recursive: true, encoding: "utf8" })
		.filter((path) => path !== ".git" && !path.startsWith(".git/"))
		.sort()
		.map((path) =>
			lstatSync(join(directory, path)).isDirectory()
				? `${path}/`
				: `${path} ${readFileSync(join(directory, path), "utf8").trim()}`,
		);

const receiptRefs = () => {
	const timeline = join(root, "config", "folder-timeline");
	return readdirSync(timeline)
		.filter((name) => name.endsWith(".git"))
		.flatMap((name) =>
			git(
				join(timeline, name),
				"for-each-ref",
				"--format=%(refname)",
				"refs/conduit/sessions",
			)
				.split("\n")
				.filter((ref) => ref.includes("/receipts/")),
		);
};

const restoreToStart = (
	repo: string,
	moveId: string,
	journal: Effect.Effect<void>,
) =>
	Effect.gen(function* () {
		const timeline = yield* FolderTimeline;
		const checkpoint = yield* timeline.checkpoint("s1", "r1", repo);
		if (!checkpoint) return yield* Effect.die("No checkpoint");
		const plan = yield* timeline.plan(repo, checkpoint.start);
		yield* timeline.restore({
			sessionId: "s1",
			moveId,
			folders: [{ directory: repo, from: plan.from, to: checkpoint.start }],
			guard: Effect.void,
			journal,
		});
		return plan.key;
	});

it("replays Interrupt.cfg: disconnect mid-restore, retry, restart", async () => {
	const repo = join(root, "repo");
	mkdirSync(repo);
	writeFileSync(join(repo, "a.txt"), "one\n");
	git(repo, "init", "-q", "-b", "main");
	git(repo, "add", ".");
	git(
		repo,
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@example.test",
		"commit",
		"-q",
		"-m",
		"i",
	);
	const journalled = new Set<string>();
	const trace: Record<string, unknown> = {};
	await run(
		Effect.gen(function* () {
			const timeline = yield* FolderTimeline;
			// A run of s1 adds new.txt (the planned delete) and edits a.txt (the planned write).
			yield* timeline.runStarted({
				sessionId: "s1",
				runId: "r1",
				directories: [repo],
			});
			writeFileSync(join(repo, "a.txt"), "two\n");
			writeFileSync(join(repo, "new.txt"), "new\n");
			yield* timeline.runEnded("r1", () => Effect.void);
			trace["0 before the move"] = listing(repo);
			// 1-4. Commit m1; the browser disconnects after the deletes (RpcServer interrupts the fiber).
			vi.stubEnv("CONDUIT_TEST_RESTORE_PAUSE_AT", "deleted");
			const fiber = yield* restoreToStart(
				repo,
				"m1",
				Effect.sync(() => void journalled.add("m1")),
			).pipe(Effect.forkChild);
			while (existsSync(join(repo, "new.txt"))) yield* Effect.sleep(10);
			yield* Fiber.interrupt(fiber);
			vi.stubEnv("CONDUIT_TEST_RESTORE_PAUSE_AT", undefined);
			trace["5 after the disconnect"] = listing(repo);
			trace["5 receipts"] = receiptRefs().length;
			// 6-13. The user commits again: a new plan from the half-moved folder, journalled and landed.
			trace["m2 key"] = yield* restoreToStart(
				repo,
				"m2",
				Effect.sync(() => void journalled.add("m2")),
			);
			trace["13 after m2 lands"] = listing(repo);
		}),
	);
	// 14-19. The daemon restarts: a fresh timeline runs startup recovery.
	await run(
		Effect.gen(function* () {
			const timeline = yield* FolderTimeline;
			yield* timeline.recoverRestores((_s, moveId) =>
				Effect.succeed(journalled.has(moveId)),
			);
		}),
	);
	trace["19 after restart"] = listing(repo);
	trace["journalled"] = [...journalled];
	trace["19 receipts"] = receiptRefs().length;
	console.log(JSON.stringify(trace, null, 1));
	// RecoveredFilesMatchHead: m2 is journalled, so the folder must hold m2's target.
	expect(listing(repo)).toEqual(trace["13 after m2 lands"]);
});
