import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer, Option, Result, Stream } from "effect";
import { describe, expect, it } from "vitest";
import type { LaunchStepId } from "../../../src/lib/contracts/launch-progress.js";
import {
	makeWorktreeLive,
	ownedWorktreePath,
} from "../../../src/lib/domain/daemon/Layers/worktree-layer.js";
import {
	LaunchProgressTracker,
	LaunchProgressTrackerLive,
} from "../../../src/lib/domain/daemon/Services/launch-progress.js";
import {
	type LaunchStepUpdate,
	type WorktreeFolder,
	WorktreeServiceTag,
} from "../../../src/lib/domain/daemon/Services/worktree-service.js";
import { worktreeFixture } from "./worktree-service-fixture.js";

// How the launch's progress could mislead the browser:
// 1. a step reports per folder, so the browser sees branch -> checkout -> branch again;
// 2. a failure leaves its step running, or fails a step that already finished;
// 3. a subscriber that joins late sees nothing instead of the current launch;
// 4. updates after the outcome rewrite it;
// 5. a Git error longer than the schema's cap is published unclamped;
// 6. a relaunch of the same draft keeps the old attempt's steps.
// Starting from origin, checkout percent and submodules:
// 7. with the toggle off, the launch fetches or writes a remote-tracking ref;
// 8. with it on, the branch starts from the local commit, or the fetch moves the
//    user's local base branch, including through a remote.<name>.fetch refspec
//    that maps onto local branches;
// 9. a failed fetch fails the launch, or falls back without saying so;
// 10. the checkout percent never arrives, repeats, or runs backwards when the
//     second folder starts from 0;
// 11. a checkout without submodules reports them running; one whose submodule
//     cannot clone fails the launch instead of warning.
describe("new-worktree launch progress", () => {
	const context = worktreeFixture();
	const {
		git,
		repositoryState,
		secondGitFolder,
		gitWrapper,
		runRealGit,
		withSubmodule,
	} = context;

	const launch = (
		folders: readonly WorktreeFolder[],
		gitExecutable?: string,
		fromOrigin?: boolean,
		baseBranches?: Readonly<Record<string, string>>,
	) => {
		const reports: [LaunchStepId, LaunchStepUpdate["status"]][] = [];
		const percents: number[] = [];
		const details = new Map<LaunchStepId, string>();
		return Effect.gen(function* () {
			const tracker = yield* LaunchProgressTracker;
			const worktrees = yield* WorktreeServiceTag;
			yield* tracker.begin("launch-1");
			const result = yield* Effect.result(
				worktrees.create(
					folders,
					baseBranches,
					undefined,
					(step, update) =>
						Effect.sync(() => {
							if (update.percent === undefined)
								reports.push([step, update.status]);
							else percents.push(update.percent);
							if (update.detail !== undefined) details.set(step, update.detail);
						}).pipe(Effect.andThen(tracker.step("launch-1", step, update))),
					fromOrigin,
				),
			);
			yield* tracker.finish(
				"launch-1",
				Result.isSuccess(result) ? undefined : result.failure.message,
			);
			// The outcome is final: a straggling report changes nothing.
			yield* tracker.step("launch-1", "submodules", { status: "running" });
			// A subscriber joining after the outcome still reads it.
			const late = yield* Stream.runHead(tracker.stream("launch-1"));
			return {
				result,
				reports,
				percents,
				details,
				progress: Option.getOrThrow(late),
			};
		}).pipe(
			Effect.provide(
				Layer.mergeAll(
					makeWorktreeLive(
						context.configDir,
						gitExecutable === undefined ? {} : { gitExecutable },
					),
					LaunchProgressTrackerLive,
				),
			),
		);
	};

	it("reports each step once across folders and ends done", async () => {
		const second = secondGitFolder();
		const { result, reports, percents, details, progress } =
			await Effect.runPromise(launch([context.folder, second]));
		expect(Result.isSuccess(result)).toBe(true);
		expect(reports).toEqual([
			["fetch", "skipped"],
			["branch", "running"],
			["branch", "done"],
			["checkout", "running"],
			["checkout", "done"],
			["submodules", "skipped"],
		]);
		expect(progress.phase).toBe("done");
		expect(progress.steps.map(({ id, status }) => [id, status])).toEqual([
			["fetch", "skipped"],
			["branch", "done"],
			["checkout", "done"],
			["submodules", "skipped"],
		]);
		const checkout = progress.steps[2];
		expect(checkout?.startedAt).toBeLessThanOrEqual(checkout?.endedAt ?? 0);
		// The mean across both checkouts: each change once, never backwards.
		expect(percents.length).toBeGreaterThan(1);
		expect(
			percents.every(
				(percent, at) => at === 0 || percent > (percents[at - 1] ?? 0),
			),
		).toBe(true);
		expect(percents.at(-1)).toBe(100);
		expect(details.get("submodules")).toBe("none");
	});

	/** An origin one commit ahead of the local main branch, which tracks it. */
	const originAhead = () => {
		const origin = join(context.fixture, "origin");
		git("clone", "-q", context.repository, origin);
		git(
			"-C",
			origin,
			"-c",
			"user.name=Origin",
			"-c",
			"user.email=origin@example.test",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"Ahead",
		);
		git("remote", "add", "origin", origin);
		git("config", "branch.main.remote", "origin");
		git("config", "branch.main.merge", "refs/heads/main");
		return git("-C", origin, "rev-parse", "HEAD");
	};
	const branchHead = (result: Awaited<ReturnType<typeof launchOf>>["result"]) =>
		git("rev-parse", `${Result.getOrThrow(result).branchName}^{commit}`);
	const launchOf = (fromOrigin: boolean, gitExecutable?: string) =>
		Effect.runPromise(launch([context.folder], gitExecutable, fromOrigin));

	it("off: skips the fetch and starts from the local base, though origin is ahead", async () => {
		originAhead();
		const local = git("rev-parse", "main");
		const { result, reports } = await launchOf(false);
		expect(reports[0]).toEqual(["fetch", "skipped"]);
		expect(branchHead(result)).toBe(local);
		expect(git("for-each-ref", "refs/remotes")).toBe("");
	});

	it("on: starts from origin's commit and leaves the local base where it was", async () => {
		const ahead = originAhead();
		const local = git("rev-parse", "main");
		const { result, reports } = await launchOf(true);
		expect(reports.slice(0, 3)).toEqual([
			["fetch", "running"],
			["fetch", "done"],
			["branch", "running"],
		]);
		expect(branchHead(result)).toBe(ahead);
		expect(git("rev-parse", "main")).toBe(local);
		expect(git("rev-parse", "refs/remotes/origin/main")).toBe(ahead);
		const checkout = Result.getOrThrow(result).worktrees[context.folder.path];
		expect(git("-C", checkout ?? "", "rev-parse", "HEAD")).toBe(ahead);
	});

	it("on: leaves the local base alone when the remote's fetch refspec maps onto local branches", async () => {
		const ahead = originAhead();
		// Git refuses to fetch into a checked-out branch, which would hide the move.
		git("checkout", "-q", "-b", "topic");
		git("config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*");
		const local = git("rev-parse", "main");
		const { result } = await Effect.runPromise(
			launch([context.folder], undefined, true, {
				[context.folder.path]: "main",
			}),
		);
		expect(branchHead(result)).toBe(ahead);
		expect(git("rev-parse", "main")).toBe(local);
	});

	it("on, without a remote: warns and starts from the local base", async () => {
		const local = git("rev-parse", "main");
		const { result, reports, details, progress } = await launchOf(true);
		expect(reports.slice(0, 2)).toEqual([
			["fetch", "running"],
			["fetch", "warning"],
		]);
		expect(details.get("fetch")).toContain("Started from local");
		expect(branchHead(result)).toBe(local);
		expect(progress.phase).toBe("done");
	});

	// Git refuses file:// submodules unless asked; the -c reaches its child clones.
	const fileSubmodulesGit = () =>
		gitWrapper(`args.unshift("-c", "protocol.file.allow=always");
${runRealGit}
process.exit(result.status ?? 1);`);

	it("initializes the new checkout's submodules", async () => {
		withSubmodule();
		const { result, reports } = await launchOf(false, fileSubmodulesGit());
		expect(reports.slice(-2)).toEqual([
			["submodules", "running"],
			["submodules", "done"],
		]);
		const checkout = Result.getOrThrow(result).worktrees[context.folder.path];
		expect(existsSync(join(checkout ?? "", "lib", "lib.txt"))).toBe(true);
	});

	it("warns and keeps the launch when a submodule cannot clone", async () => {
		rmSync(withSubmodule(), { recursive: true, force: true });
		const { result, reports, details, progress } = await launchOf(
			false,
			fileSubmodulesGit(),
		);
		expect(Result.isSuccess(result)).toBe(true);
		expect(reports.slice(-2)).toEqual([
			["submodules", "running"],
			["submodules", "warning"],
		]);
		expect(details.get("submodules")).toContain("submodule");
		expect(progress.phase).toBe("done");
	});

	it("fails the running checkout with Git's error and rolls back both folders", async () => {
		const second = secondGitFolder();
		const before = [repositoryState(), repositoryState(second.path)];
		const target = ownedWorktreePath(context.configDir, second);
		const executable =
			gitWrapper(`if (args.includes("worktree") && args.includes("add") && args.includes(${JSON.stringify(target)})) {
  process.stderr.write("forced checkout failure");
  process.exit(42);
}
${runRealGit}
process.exit(result.status ?? 1);`);
		const { result, progress } = await Effect.runPromise(
			launch([context.folder, second], executable),
		);
		expect(Result.isFailure(result)).toBe(true);
		expect(progress.phase).toBe("failed");
		expect(progress.steps.map(({ id, status }) => [id, status])).toEqual([
			["fetch", "skipped"],
			["branch", "done"],
			["checkout", "failed"],
			["submodules", "pending"],
		]);
		expect(progress.steps[2]?.detail).toContain("forced checkout failure");
		expect([repositoryState(), repositoryState(second.path)]).toEqual(before);
	});

	it("clamps a long error and starts a relaunch of the same draft from pending steps", async () => {
		const progress = await Effect.runPromise(
			Effect.gen(function* () {
				const tracker = yield* LaunchProgressTracker;
				yield* tracker.begin("launch-1");
				yield* tracker.step("launch-1", "branch", { status: "running" });
				yield* tracker.finish("launch-1", "x".repeat(300));
				const failed = Option.getOrThrow(
					yield* Stream.runHead(tracker.stream("launch-1")),
				);
				yield* tracker.begin("launch-1");
				const relaunched = Option.getOrThrow(
					yield* Stream.runHead(tracker.stream("launch-1")),
				);
				return { failed, relaunched };
			}).pipe(Effect.provide(LaunchProgressTrackerLive)),
		);
		expect(progress.failed.steps[1]).toMatchObject({
			status: "failed",
			detail: `${"x".repeat(199)}…`,
		});
		expect(progress.relaunched.phase).toBe("running");
		expect(progress.relaunched.sequence).toBeGreaterThan(
			progress.failed.sequence,
		);
		expect(
			progress.relaunched.steps.every((step) => step.status === "pending"),
		).toBe(true);
	});
});
