import { describe, expect, it } from "vitest";
import type { RootTaskRun } from "../../../src/lib/contracts/root-tasks.js";
import {
	elapsed,
	launchMeta,
	launchUsage,
	turnTasks,
} from "../../../src/lib/frontend/utils/turn-tasks.js";
import { rootTaskRun } from "../../helpers/root-task-run.js";

const T = 1_000_000;

/** The row of one run whose launching tool call holds `metadata`, the task's own progress. */
const row = (
	metadata: Record<string, unknown>,
	more: Partial<RootTaskRun> = {},
) => {
	const task = turnTasks(
		{
			id: "turn",
			segments: [
				{
					activity: [
						{
							type: "tool",
							uuid: "message/step",
							id: "step",
							name: "Task",
							status: "completed",
							metadata,
						},
					],
					reply: [],
				},
			],
			preface: [],
			notices: [],
			live: true,
		},
		[
			rootTaskRun("agent", "run", {
				toolCallId: "step",
				description: "agent A",
				openedAt: T,
				...more,
			}),
		],
		Number.POSITIVE_INFINITY,
	).byCall.get("step");
	if (task === undefined) throw new Error("the run has no row");
	return task;
};
const done = { state: "ended", outcome: "completed" } as const;

describe("a run's row reads its progress from its launching tool call", () => {
	it("runs on a live clock from the run's start, less paused time (14)", () => {
		const running = row(
			{ currentStep: "Running pnpm test", totalTokens: 18_506, toolUses: 2 },
			{ pausedMs: 2_000 },
		);
		expect(running).toMatchObject({
			state: { kind: "running" },
			step: "Running pnpm test",
			tokens: 18_506,
			toolCalls: 2,
		});
		expect(launchMeta(running, T + 65_000)).toBe("1m 3s");
		expect(launchUsage(running)).toBe("19k tokens · 2 tools");
	});

	it("holds still throughout an active pause and resumes afterwards (14)", () => {
		const paused = row(
			{},
			{ paused: true, pausedMs: 2_000, pausedAt: T + 10_000 },
		);
		expect(elapsed(paused, T + 20_000)).toBe(8_000);
		expect(launchMeta(paused, T + 60_000)).toBe("paused · 8s");
		expect(elapsed(row({}, { pausedMs: 62_000 }), T + 72_000)).toBe(10_000);
	});

	it("[hyx7k.7] says a stopping run is stopping, its time and step as they were", () => {
		const stopping = row({ currentStep: "Bash" }, { state: "stopping" });
		expect(launchMeta(stopping, T + 5_000)).toBe("stopping · 5s");
		expect(stopping.step).toBe("Bash");
		const paused = row(
			{},
			{ state: "stopping", paused: true, pausedAt: T + 10_000 },
		);
		expect(launchMeta(paused, T + 60_000)).toBe("stopping · 10s");
	});

	it.each([
		[
			"the last tool when the step only repeats the task",
			{ currentStep: "agent A", lastToolName: "Read" },
			"Read",
		],
		[
			"the active tool before any progress names a step",
			{ activeToolName: "Bash" },
			"Bash",
		],
	])("names %s", (_, metadata, step) => {
		expect(row(metadata).step).toBe(step);
	});

	it("folds to the finish message's own duration, not a progress reading", () => {
		const finished = row(
			{
				currentStep: "Running pnpm test",
				taskDurationMs: 18_177,
				endTime: T + 99_000,
				totalTokens: 23_551,
				toolUses: 6,
			},
			done,
		);
		expect(finished.step).toBeUndefined();
		expect(launchMeta(finished, T + 120_000)).toBe("done · 18s");
		expect(launchUsage(finished)).toBe("24k tokens · 6 tools");
	});

	it("times a run with no usage from its end, less paused time and never below zero", () => {
		// `durationMs` is a progress reading, never final.
		const progress = { durationMs: 3_000 };
		const timed = row(
			{ ...progress, endTime: T + 41_000 },
			{ ...done, pausedMs: 1_000 },
		);
		expect(launchMeta(timed, T + 600_000)).toBe("done · 40s");
		expect(elapsed(row({ endTime: T - 5_000 }, done), T)).toBe(0);
		expect(launchMeta(row(progress, done), T)).toBe("done");
	});
});

it("a turn with no prompt that only replied starts at its reply", () => {
	const uncalled = (taskId: string, openedAt: number): RootTaskRun => {
		const { toolCallId: _, ...run } = rootTaskRun(taskId, "run", { openedAt });
		return run;
	};
	const tasks = turnTasks(
		{
			id: "turn",
			segments: [
				{
					activity: [],
					reply: [
						{
							type: "assistant",
							uuid: "message/reply",
							rawText: "Tidying",
							html: "",
							finalized: true,
							createdAt: T,
						},
					],
				},
			],
			preface: [],
			notices: [],
			live: false,
		},
		[uncalled("earlier", T - 1), uncalled("main", T + 1)],
		Number.POSITIVE_INFINITY,
	);
	expect(tasks.uncalled.map(({ id }) => id)).toEqual([
		expect.stringContaining("main"),
	]);
});

it("each group counts its kind at every depth, and lists what the turn started", () => {
	const shell = { taskType: "local_bash" };
	const under = (taskId: string) => ({ parent: { taskId, runId: "run" } });
	const tasks = turnTasks(
		{
			id: "turn",
			user: {
				type: "user",
				uuid: "user",
				text: "Go",
				createdAt: T,
			},
			segments: [],
			preface: [],
			notices: [],
			live: true,
		},
		[
			rootTaskRun("agent", "run", { openedAt: T }),
			rootTaskRun("tests", "run", { ...shell, ...under("agent"), openedAt: T }),
			rootTaskRun("helper", "run", { ...under("agent"), openedAt: T }),
			rootTaskRun("idle", "run", { paused: true, openedAt: T }),
		].map(({ toolCallId: _, ...run }) => run),
		Number.POSITIVE_INFINITY,
	);
	expect(
		tasks.groups.map(({ kind, tasks, running }) => [
			kind,
			tasks.map(({ taskId }) => taskId),
			running,
		]),
	).toEqual([
		["subagent", ["agent", "idle"], 2],
		["shell", [], 1],
	]);
});
