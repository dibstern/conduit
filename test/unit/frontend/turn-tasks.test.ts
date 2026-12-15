// turnTasks through its interface: turnTasks, elapsed and byId, plus the
// formatters a launching step shows. Failure modes, written before the code:
//  1. A task leaves the live list before its outcome arrives: it reads running
//     while settling, then gone.
//  2. The outcome arrives while the task is still listed: the outcome wins.
//  3. Completed, failed and stopped outcomes land in Finished as themselves.
//  4. A foreground subagent runs while its step runs and finishes with the
//     step's outcome; it is never stuck running.
//  5. A task nested under one this turn launched nests under it, even after
//     that task finished.
//  6. A task reached only through its ancestor list still nests.
//  7. A task nested under another turn's task is not counted.
//  8. A parent loop ends, and each task appears once.
//  9. A launching step without a task type groups under Other.
// 10. A task id on two steps is listed once.
// 11. Groups come in the fixed kind order; empty groups are left out.
// 12. running is exactly the running tasks in the groups plus nested tasks.
// 13. A stale task reads unknown, stays in its group, and is not running.
// 14. elapsed leaves out paused time and holds still while paused.
// 15. byId holds every launching step's task and nothing else.
// 16. Stop sends a task plus exactly the nested tasks its row lists.
// 17. The server ends a background task with no outcome (lost, delisted): it
//     reads that end at once, whatever the lists still say, and is neither
//     running nor shown in its group.
// 18. A later outcome on an ended task wins over the end.

import { describe, expect, it } from "vitest";
import { segmentAppearance } from "../../../src/lib/frontend/components/chat/activity-style.js";
import type { ToolMessage } from "../../../src/lib/frontend/types.js";
import { taskStopIds } from "../../../src/lib/frontend/utils/task-tree.js";
import {
	elapsed,
	launchMeta,
	launchStatus,
	launchUsage,
	type TaskLists,
	type TurnTask,
	turnTasks,
} from "../../../src/lib/frontend/utils/turn-tasks.js";
import type {
	ActivityPart,
	Turn,
} from "../../../src/lib/frontend/utils/turns.js";
import type { BackgroundTask } from "../../../src/lib/shared-types.js";

const T = 1_800_000_000_000;
let seq = 0;

const step = (
	name: string,
	input: Record<string, unknown>,
	metadata: Record<string, unknown> = {},
	fields: Partial<ToolMessage> = {},
): ToolMessage => {
	const n = ++seq;
	// A task's outcome reaches the browser as the step's status, as history sends it.
	const { outcome, ...rest } = metadata;
	return {
		type: "tool",
		uuid: `msg${n}/part${n}`,
		id: `call${n}`,
		name,
		input,
		status: "completed",
		metadata: rest,
		...fields,
		...(outcome === "completed" && {
			status: "completed",
			outcome: "succeeded",
		}),
		...(outcome === "failed" && { status: "error", outcome: "failed" }),
		...(outcome === "stopped" && { status: "stopped" }),
	};
};
const read = (path: string) => step("Read", { tool: "Read", filePath: path });
/** A Task step that launched `id` in the background. */
const agent = (
	id: string,
	metadata: Record<string, unknown> = {},
	fields: Partial<ToolMessage> = {},
) =>
	step(
		"Task",
		{ tool: "Task", description: id, prompt: "go" },
		{ providerTaskId: id, backgrounded: true, ...metadata },
		fields,
	);
const shell = (id: string, metadata: Record<string, unknown> = {}) =>
	step(
		"Bash",
		{ tool: "Bash", command: "sleep 40" },
		{
			providerTaskId: id,
			backgrounded: true,
			subagentType: "local_bash",
			...metadata,
		},
	);

const turnOf = (activity: ActivityPart[], ...more: ActivityPart[][]): Turn => ({
	id: `turn${++seq}`,
	preface: [],
	segments: [activity, ...more].map((parts) => ({
		activity: parts,
		reply: [],
	})),
	notices: [],
	live: false,
});
const liveTurn = (activity: ActivityPart[]): Turn => ({
	...turnOf(activity),
	live: true,
});

const task = (
	id: string,
	fields: Partial<BackgroundTask> = {},
): BackgroundTask => ({
	id,
	type: "local_agent",
	description: id,
	firstSeenAt: T,
	...fields,
});
const lists = (
	live: readonly BackgroundTask[] = [],
	{
		settling = [],
		stale = [],
	}: { settling?: readonly string[]; stale?: readonly BackgroundTask[] } = {},
): TaskLists => ({ live, settling: new Set(settling), stale });

const ids = (set: ReadonlySet<string>) => [...set].sort();
const only = (turn: Turn, taskLists: TaskLists): TurnTask => {
	const [first, ...rest] = turnTasks(turn, taskLists).byId.values();
	expect(rest).toEqual([]);
	if (!first) throw new Error("no task");
	return first;
};
const groupsOf = (turn: Turn, taskLists: TaskLists) =>
	turnTasks(turn, taskLists).groups.map((group) => [
		group.kind,
		group.tasks.map((t) => t.id),
	]);

describe("a background task's state", () => {
	it("reads running while settling, then gone (1)", () => {
		const turn = turnOf([shell("sh")]);
		const settling = turnTasks(turn, lists([], { settling: ["sh"] }));
		expect(settling.byId.get("sh")?.state).toEqual({ kind: "running" });
		expect(ids(settling.running)).toEqual(["sh"]);
		const gone = turnTasks(turn, lists());
		expect(gone.byId.get("sh")?.state).toEqual({ kind: "gone" });
		expect(gone.running.size).toBe(0);
		expect(gone.finished.map((t) => t.id)).toEqual(["sh"]);
		expect(gone.groups).toEqual([]);
	});

	it("takes the outcome over the live list and the settle window (2)", () => {
		const turn = turnOf([shell("sh", { outcome: "completed" })]);
		for (const taskLists of [
			lists([task("sh")]),
			lists([], { settling: ["sh"] }),
			lists([], { stale: [task("sh")] }),
		])
			expect(only(turn, taskLists).state).toEqual({
				kind: "finished",
				outcome: "completed",
			});
	});

	it("lands each outcome in Finished as itself (3)", () => {
		const turn = turnOf([
			agent("ok", { outcome: "completed" }),
			agent("bad", { outcome: "failed" }),
			agent("halt", { outcome: "stopped" }),
		]);
		const view = turnTasks(
			turn,
			lists([task("ok"), task("bad"), task("halt")]),
		);
		expect(view.finished.map((t) => [t.id, launchStatus(t.state)])).toEqual([
			["ok", "done"],
			["bad", "failed"],
			["halt", "stopped"],
		]);
		expect(view.groups).toEqual([]);
		expect(view.running.size).toBe(0);
	});

	it("reads the server's end over the lists until an outcome arrives (17, 18)", () => {
		for (const taskLists of [
			lists([task("a")]),
			lists([], { settling: ["a"] }),
			lists([], { stale: [task("a")] }),
			lists(),
		]) {
			const lost = turnTasks(
				turnOf([agent("a", {}, { endedBy: "lost" })]),
				taskLists,
			);
			const ended = lost.byId.get("a");
			expect(ended?.state).toEqual({ kind: "ended", by: "lost" });
			expect(ended && launchMeta(ended, T)).toBe("lost");
			expect(lost.running.size).toBe(0);
			expect(lost.groups).toEqual([]);
			expect(lost.finished.map((t) => t.id)).toEqual(["a"]);
		}
		expect(
			only(turnOf([agent("a", {}, { endedBy: "delisted" })]), lists()).state,
		).toEqual({ kind: "ended", by: "delisted" });
		expect(
			only(
				turnOf([agent("a", { outcome: "completed" }, { endedBy: "delisted" })]),
				lists(),
			).state,
		).toEqual({ kind: "finished", outcome: "completed" });
	});

	it("reads unknown while the server re-checks, never settling (13)", () => {
		const turn = turnOf([agent("a"), shell("sh")]);
		const view = turnTasks(
			turn,
			lists([], {
				stale: [task("a"), task("sh", { type: "local_bash" })],
				settling: ["a"],
			}),
		);
		expect(view.byId.get("a")?.state).toEqual({ kind: "unknown" });
		expect(view.byId.get("sh")?.state).toEqual({ kind: "unknown" });
		expect(launchStatus({ kind: "unknown" })).toBe("checking");
		expect(view.groups.map((g) => [g.kind, g.tasks.map((t) => t.id)])).toEqual([
			["subagent", ["a"]],
			["shell", ["sh"]],
		]);
		expect(view.finished).toEqual([]);
		expect(view.running.size).toBe(0);
	});
});

describe("a foreground subagent", () => {
	const fg = (fields: Partial<ToolMessage> = {}, metadata = {}) =>
		step(
			"Task",
			{ tool: "Task", description: "look around", prompt: "go" },
			{ providerTaskId: "fg", subagentType: "local_agent", ...metadata },
			fields,
		);

	it("runs while its step runs, then finishes with the step's outcome (4)", () => {
		const running = turnTasks(liveTurn([fg({ status: "running" })]), lists());
		expect(running.byId.get("fg")?.state).toEqual({ kind: "foreground" });
		expect(ids(running.running)).toEqual(["fg"]);
		expect(groupsOf(liveTurn([fg({ status: "pending" })]), lists())).toEqual([
			["subagent", ["fg"]],
		]);
		const outcomes = [
			[liveTurn([fg()]), "completed"],
			[liveTurn([fg({ status: "error" })]), "failed"],
			[turnOf([fg({ isError: true })]), "failed"],
			[turnOf([fg({ outcome: "failed" })]), "failed"],
			[turnOf([fg({ endedBy: "run" })]), "stopped"],
			[turnOf([fg({ status: "stopped" })]), "stopped"],
			// Never stuck running: the turn ended under a step still marked running.
			[turnOf([fg({ status: "running" })]), "stopped"],
		] as const;
		for (const [turn, outcome] of outcomes)
			expect(only(turn, lists([task("fg")])).state).toEqual({
				kind: "finished",
				outcome,
			});
	});

	it("takes a stored outcome over its running step", () => {
		const turn = liveTurn([
			fg({ status: "running" }, { outcome: "completed" }),
		]);
		expect(only(turn, lists()).state).toEqual({
			kind: "finished",
			outcome: "completed",
		});
	});

	it("becomes a background task once task_updated moves it there", () => {
		const foreground = fg({ status: "running" }, { taskStartedAt: T });
		expect(only(liveTurn([foreground]), lists([task("fg")])).state.kind).toBe(
			"foreground",
		);
		const moved = {
			...foreground,
			metadata: { ...foreground.metadata, backgrounded: true },
		};
		expect(only(liveTurn([moved]), lists([task("fg")])).state.kind).toBe(
			"running",
		);
	});
});

describe("nesting", () => {
	it("nests a task under this turn's task, even after it finished (5)", () => {
		const live = [
			task("agentA"),
			task("inner", { type: "local_bash", parentTaskId: "agentA" }),
			task("deeper", { type: "local_bash", parentTaskId: "inner" }),
		];
		const running = turnTasks(turnOf([agent("agentA")]), lists(live));
		expect(running.byId.get("agentA")?.nested.map((t) => t.id)).toEqual([
			"inner",
			"deeper",
		]);
		const done = turnTasks(
			turnOf([agent("agentA", { outcome: "completed" })]),
			lists(live),
		);
		expect(done.byId.get("agentA")?.nested.map((t) => t.id)).toEqual([
			"inner",
			"deeper",
		]);
		expect(ids(done.running)).toEqual(["deeper", "inner"]);
	});

	it("nests through the ancestor list when the direct parent is off it (6)", () => {
		const turn = turnOf([agent("agentA", { outcome: "completed" })]);
		const live = [
			task("deeper", {
				parentTaskId: "middle",
				ancestorTaskIds: ["middle", "agentA"],
			}),
			task("elsewhere", {
				parentTaskId: "foreign",
				ancestorTaskIds: ["foreign", "agentX"],
			}),
		];
		const view = turnTasks(turn, lists(live));
		expect(view.byId.get("agentA")?.nested.map((t) => t.id)).toEqual([
			"deeper",
		]);
		expect(ids(view.running)).toEqual(["deeper"]);
	});

	it("leaves out tasks under another turn's task (7)", () => {
		const turn = turnOf([shell("shell"), read("a.ts")], [agent("agentA")]);
		const live = [
			task("shell", { type: "local_bash" }),
			task("agentA"),
			task("elsewhere"),
			task("foreign", { parentTaskId: "agentX" }),
		];
		expect(ids(turnTasks(turn, lists(live)).running)).toEqual([
			"agentA",
			"shell",
		]);
	});

	it("ends a parent loop and lists each task once (8)", () => {
		const live = [
			task("x", { parentTaskId: "y" }),
			task("y", { parentTaskId: "x" }),
			task("z", { parentTaskId: "z" }),
		];
		expect(turnTasks(turnOf([read("a.ts")]), lists(live)).running.size).toBe(0);
		const view = turnTasks(turnOf([agent("x")]), lists(live));
		expect(view.byId.get("x")?.nested.map((t) => t.id)).toEqual(["y"]);
		expect(ids(view.running)).toEqual(["x", "y"]);
		const twice = turnTasks(
			turnOf([agent("agentA"), agent("agentB")]),
			lists([
				task("agentA"),
				task("agentB"),
				task("inner", { parentTaskId: "agentA" }),
				task("deeper", {
					parentTaskId: "inner",
					ancestorTaskIds: ["inner", "agentA"],
				}),
				task("foreign", { parentTaskId: "agentX" }),
			]),
		);
		expect(twice.byId.get("agentA")?.nested.map((t) => t.id)).toEqual([
			"inner",
			"deeper",
		]);
		expect(ids(twice.running)).toEqual(["agentA", "agentB", "deeper", "inner"]);
	});

	it("does not count a finished launch again through its live parent", () => {
		const turn = turnOf([
			agent("agentA"),
			agent("inner", { outcome: "completed" }),
		]);
		const live = [task("agentA"), task("inner", { parentTaskId: "agentA" })];
		expect(ids(turnTasks(turn, lists(live)).running)).toEqual(["agentA"]);
	});

	it("keeps a finished or foreground agent's nested tasks running", () => {
		const turn = turnOf([
			agent("agentA", { outcome: "completed" }),
			agent("fg", { backgrounded: false }),
		]);
		const live = [
			task("agentA"),
			task("fg"),
			task("inner", { parentTaskId: "agentA" }),
			task("fgShell", { parentTaskId: "fg" }),
		];
		expect(ids(turnTasks(turn, lists(live)).running)).toEqual([
			"fgShell",
			"inner",
		]);
	});

	it("does not invent liveness after a reload or restart with an empty list", () => {
		expect(turnTasks(turnOf([shell("sh")]), lists()).running.size).toBe(0);
	});

	it("sends Stop the task and exactly the nested tasks its row lists (16)", () => {
		const live = [
			task("other", { type: "local_bash" }),
			task("nested", { type: "local_bash", parentTaskId: "agent" }),
			task("agent"),
			task("deep", { type: "local_bash", parentTaskId: "nested" }),
			task("skip", { ancestorTaskIds: ["gone", "agent"] }),
		];
		const view = turnTasks(
			turnOf([agent("agent"), shell("other")]),
			lists(live),
		);
		for (const id of ["agent", "other"]) {
			const row = view.byId.get(id);
			expect(new Set(taskStopIds(live, id))).toEqual(
				new Set([id, ...(row?.nested.map((t) => t.id) ?? [])]),
			);
		}
		expect(taskStopIds(live, "agent")).toEqual([
			"skip",
			"deep",
			"nested",
			"agent",
		]);
	});
});

describe("Stop's ids", () => {
	const sh = (id: string, parentTaskId?: string) =>
		task(id, { type: "local_bash", ...(parentTaskId ? { parentTaskId } : {}) });
	const live = [
		sh("other"),
		sh("nested", "agent"),
		sh("agent"),
		sh("deep", "nested"),
	];

	it("stops one shell, and an agent's descendants before the agent", () => {
		expect(taskStopIds(live, "other")).toEqual(["other"]);
		expect(taskStopIds(live, "agent")).toEqual(["deep", "nested", "agent"]);
		expect(taskStopIds(live, "finished")).toEqual([]);
	});

	it("stops each id once, with missing ancestors or cycles", () => {
		expect(taskStopIds([], "x")).toEqual([]);
		expect(taskStopIds([sh("a", "b"), sh("b", "a")], "a")).toEqual(["b", "a"]);
		expect(
			taskStopIds(
				[
					sh("agent"),
					{ ...sh("child", "gone"), ancestorTaskIds: ["gone", "agent"] },
				],
				"agent",
			),
		).toEqual(["child", "agent"]);
	});
});

describe("groups", () => {
	it("puts a step with no task type under Other, named task (9)", () => {
		const untyped = step(
			"Monitor",
			{ tool: "Unknown", name: "Monitor", raw: {} },
			{ providerTaskId: "m", backgrounded: true },
		);
		const view = turnTasks(turnOf([untyped]), lists([], { settling: ["m"] }));
		expect(view.groups.map((g) => g.kind)).toEqual(["other"]);
		expect(view.byId.get("m")?.kind).toMatchObject({
			group: "other",
			label: "task",
		});
	});

	it("reads an agent type stored over the task type as a subagent", () => {
		// task_progress overwrote local_agent with the agent's type on older sessions.
		const turn = turnOf([agent("a", { subagentType: "general-purpose" })]);
		expect(only(turn, lists()).kind).toMatchObject({
			group: "subagent",
			label: "subagent",
		});
	});

	it("prefers the listed task's type and keeps its kind once finished", () => {
		const turn = turnOf([
			step(
				"Monitor",
				{ tool: "Unknown", name: "Monitor", raw: {} },
				{
					providerTaskId: "m",
					backgrounded: true,
					subagentType: "monitor_mcp",
				},
			),
		]);
		expect(
			only(turn, lists([task("m", { type: "monitor" })])).kind,
		).toMatchObject({
			label: "monitor",
			group: "other",
		});
		expect(only(turn, lists()).kind.label).toBe("monitor_mcp");
		const done = turnOf([shell("sh", { outcome: "completed" })]);
		expect(only(done, lists()).kind).toMatchObject({
			label: "shell",
			group: "shell",
		});
	});

	it("lists a task id on two steps once, from the first step (10)", () => {
		const launch = agent("a");
		const resend = step(
			"SendMessage",
			{ tool: "Unknown", name: "SendMessage", raw: {} },
			{ providerTaskId: "a", backgrounded: true },
		);
		const view = turnTasks(turnOf([launch], [resend]), lists([task("a")]));
		expect(view.groups.flatMap((g) => g.tasks.map((t) => t.id))).toEqual(["a"]);
		expect(view.byId.get("a")?.stepRef.messageId).toBe(
			launch.uuid.split("/")[0],
		);
	});

	it("orders groups subagent, shell, workflow, other, and drops empty ones (11)", () => {
		const workflow = step(
			"Workflow",
			{ tool: "Unknown", name: "Workflow", raw: {} },
			{
				providerTaskId: "wf",
				backgrounded: true,
				subagentType: "local_workflow",
			},
		);
		const monitor = shell("mon", { subagentType: "monitor" });
		const turn = turnOf([
			monitor,
			shell("sh"),
			workflow,
			shell("sh2"),
			agent("a"),
		]);
		const settling = ["mon", "sh", "wf", "sh2", "a"];
		expect(groupsOf(turn, lists([], { settling }))).toEqual([
			["subagent", ["a"]],
			["shell", ["sh", "sh2"]],
			["workflow", ["wf"]],
			["other", ["mon"]],
		]);
		expect(
			groupsOf(turnOf([shell("sh"), monitor]), lists([], { settling })),
		).toEqual([
			["shell", ["sh"]],
			["other", ["mon"]],
		]);
	});

	it("makes running exactly the groups' running tasks and nested tasks (12)", () => {
		const turn = turnOf([
			agent("run"),
			agent("done", { outcome: "completed" }),
			agent("stale"),
			agent("gone"),
			shell("settle"),
		]);
		const view = turnTasks(
			turn,
			lists(
				[
					task("run"),
					task("runChild", { parentTaskId: "run" }),
					task("doneChild", { parentTaskId: "done" }),
					task("loose"),
				],
				{ settling: ["settle"], stale: [task("stale")] },
			),
		);
		const shownRunning = view.groups.flatMap((g) =>
			g.tasks.filter(
				(t) => t.state.kind === "running" || t.state.kind === "foreground",
			),
		);
		const nested = [...view.byId.values()].flatMap((t) =>
			t.nested.map((n) => n.id),
		);
		expect(ids(view.running)).toEqual(
			[...shownRunning.map((t) => t.id), ...nested].sort(),
		);
		expect(ids(view.running)).toEqual([
			"doneChild",
			"run",
			"runChild",
			"settle",
		]);
		expect(view.finished.map((t) => t.id)).toEqual(["done", "gone"]);
	});
});

describe("byId (15)", () => {
	it("holds every launching step's task and nothing else", () => {
		// Codex's Bash carries a process id, but runs in the foreground: not a task.
		const codexBash = step(
			"Bash",
			{ tool: "Bash", command: "ls" },
			{ providerTaskId: "proc-1" },
		);
		const fg = step(
			"Task",
			{ tool: "Task", description: "fg", prompt: "go" },
			{ providerTaskId: "fg" },
		);
		const turn = turnOf(
			[read("a.ts"), codexBash, agent("a"), fg],
			[shell("sh")],
		);
		const view = turnTasks(turn, lists());
		expect([...view.byId.keys()]).toEqual(["a", "fg", "sh"]);
		expect(turnTasks(turnOf([read("a.ts")]), lists()).byId.size).toBe(0);
	});

	it("carries the launching step and its child session", () => {
		const launch = agent("a", { childSessionId: "claude-subagent-a" });
		const row = only(turnOf([launch]), lists());
		const [messageId, partId] = launch.uuid.split("/");
		expect(row.stepRef).toEqual({ messageId, partId });
		expect(row.childSessionId).toBe("claude-subagent-a");
		expect(row.title).toBe("a");
		expect(only(turnOf([shell("sh")]), lists()).childSessionId).toBeUndefined();
		expect(
			only(turnOf([shell("sh")]), lists([task("sh", { description: "Sleep" })]))
				.title,
		).toBe("Sleep");
	});
});

describe("a launching step's row", () => {
	const started = { taskStartedAt: T };
	const listed = lists([task("taskA")]);
	const agentA = (metadata: Record<string, unknown>) =>
		step(
			"Task",
			{ tool: "Task", description: "agent A", prompt: "go" },
			{ providerTaskId: "taskA", backgrounded: true, ...metadata },
		);
	const row = (tool: ToolMessage, taskLists = listed) =>
		only(turnOf([tool]), taskLists);

	it("runs on a live clock from task_started, less paused time (14)", () => {
		const running = row(
			agentA({
				...started,
				pausedMs: 2_000,
				currentStep: "Running pnpm test",
				totalTokens: 18_506,
				toolUses: 2,
			}),
		);
		expect(running).toMatchObject({
			state: { kind: "running" },
			step: "Running pnpm test",
			tokens: 18_506,
			toolCalls: 2,
			nested: [],
		});
		expect(elapsed(running, T + 65_000)).toBe(63_000);
		expect(launchMeta(running, T + 65_000)).toBe("1m 3s");
		expect(launchUsage(running)).toBe("19k tokens · 2 tools");
	});

	it("holds still throughout an active pause and resumes afterwards (14)", () => {
		const paused = row(
			agentA({ ...started, pausedMs: 2_000, pausedAt: T + 10_000 }),
		);
		expect(elapsed(paused, T + 20_000)).toBe(8_000);
		expect(elapsed(paused, T + 60_000)).toBe(8_000);
		const resumed = row(
			agentA({ ...started, pausedMs: 62_000, pausedAt: null }),
		);
		expect(elapsed(resumed, T + 72_000)).toBe(10_000);
	});

	it("names the last tool when the step only repeats the task", () => {
		expect(
			row(agentA({ ...started, currentStep: "agent A", lastToolName: "Read" }))
				.step,
		).toBe("Read");
	});

	it("shows the active tool before any task progress supplies a step", () => {
		expect(row(agentA({ ...started, activeToolName: "Bash" })).step).toBe(
			"Bash",
		);
	});

	it("folds to the finish message's own duration, not a progress reading", () => {
		const done = row(
			agentA({
				...started,
				outcome: "completed",
				durationMs: 18_177,
				taskDurationMs: 18_177,
				endTime: T + 99_000,
				totalTokens: 23_551,
				toolUses: 6,
			}),
			lists(),
		);
		expect(done.state).toEqual({ kind: "finished", outcome: "completed" });
		expect(elapsed(done, T + 120_000)).toBe(18_177);
		expect(done.step).toBeUndefined();
		expect(launchMeta(done, T + 120_000)).toBe("done · 18s");
		expect(launchUsage(done)).toBe("24k tokens · 6 tools");
	});

	it("times a shell with no usage from task_updated end, less paused time", () => {
		const done = row(
			shell("shell", {
				...started,
				durationMs: 3_000, // a stale progress reading, never final
				outcome: "completed",
				endTime: T + 41_000,
				pausedMs: 1_000,
			}),
			lists(),
		);
		expect(elapsed(done, T + 600_000)).toBe(40_000);
		expect(launchMeta(done, T + 600_000)).toBe("done · 40s");
	});

	it("tells failed from stopped, and an outcome wins over the live list", () => {
		expect(row(agentA({ ...started, outcome: "failed" })).state).toEqual({
			kind: "finished",
			outcome: "failed",
		});
		const stopped = row(agentA({ ...started, outcome: "stopped" }));
		expect(stopped.state).toEqual({ kind: "finished", outcome: "stopped" });
		expect(launchMeta(stopped, T)).toBe("stopped");
	});

	it("is no longer running once off the list with no outcome", () => {
		// A restart empties the list and the step was never seen leaving it.
		const gone = row(agentA({ ...started, totalTokens: 900 }), lists());
		expect(gone.state).toEqual({ kind: "gone" });
		expect(elapsed(gone, T + 5_000)).toBeUndefined();
		expect(launchMeta(gone, T + 5_000)).toBe("no longer running");
		expect(launchUsage(gone)).toBe("900 tokens");
	});

	it("never shows a negative time across clocks", () => {
		const done = row(
			agentA({ ...started, outcome: "completed", endTime: T - 5_000 }),
		);
		expect(elapsed(done, T)).toBe(0);
	});

	it("lists the live tasks the agent started, not its siblings", () => {
		const view = row(
			agentA(started),
			lists([
				task("taskA"),
				task("shell1", { parentTaskId: "taskA" }),
				task("shell2", { parentTaskId: "taskA" }),
				task("other", { parentTaskId: "taskB" }),
				task("top"),
			]),
		);
		expect(view.nested.map((t) => t.id)).toEqual(["shell1", "shell2"]);
	});

	it("stops a finished launching step breathing even if its tool status is stale", () => {
		const finished = agent(
			"agentA",
			{ outcome: "completed" },
			{ status: "running" },
		);
		const { running } = turnTasks(turnOf([finished]), lists([task("agentA")]));
		expect(segmentAppearance(finished, running).running).toBe(false);
	});
});
