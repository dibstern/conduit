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
describe("new-worktree launch progress", () => {
	const context = worktreeFixture();
	const { repositoryState, secondGitFolder, gitWrapper, runRealGit } = context;

	const launch = (
		folders: readonly WorktreeFolder[],
		gitExecutable?: string,
	) => {
		const reports: [LaunchStepId, LaunchStepUpdate["status"]][] = [];
		return Effect.gen(function* () {
			const tracker = yield* LaunchProgressTracker;
			const worktrees = yield* WorktreeServiceTag;
			yield* tracker.begin("launch-1");
			const result = yield* Effect.result(
				worktrees.create(folders, undefined, undefined, (step, update) =>
					Effect.sync(() => reports.push([step, update.status])).pipe(
						Effect.andThen(tracker.step("launch-1", step, update)),
					),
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
			return { result, reports, progress: Option.getOrThrow(late) };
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
		const { result, reports, progress } = await Effect.runPromise(
			launch([context.folder, second]),
		);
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
