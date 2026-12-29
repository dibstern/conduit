// Session Activity (hyx7k.1): the one module that derives what a session row shows, from the Run
// Ledger's Task Run view, the linked servers, the active Run and the open prompts.
// Failure modes: a work run reads calm, or a monitor, ambient or serving run reads working; an
// awaited server reads calm; an ended run still counts; a checking or stopping work run reads calm
// (F11), or a checking run shows live or joins the header count; a paused or ambient run counts; an
// Unknown list with no runs reads idle; the header count disagrees with the listed runs; a wake
// Run loses its task's name once the task ends; needs-you hides what runs; a goal moves the
// foreground; background work alone reads busy; attention leaves its priority order; a background
// agent child's turn makes its root working; why-busy opens beside a calm glyph, drops a reason, or
// names members when the row's own activity explains the glyph.
import { describe, expect, it } from "vitest";
import type { GoalPhase } from "../../../src/lib/provider/goal-tracker.js";
import {
	busyReasons,
	deriveSessionActivity,
	deriveSessionTasks,
	rollUpActivity,
	rowAttention,
	rowStatus,
	runningAttention,
	type SessionActivityFacts,
	type TaskRunView,
} from "../../../src/lib/session/session-activity-view.js";
import type { SessionInfo } from "../../../src/lib/shared-types.js";

const run = (id: string, over: Partial<TaskRunView> = {}): TaskRunView => ({
	key: { taskId: id },
	taskType: "local_bash",
	kind: "shell",
	description: id,
	state: "open",
	checking: false,
	paused: false,
	pausedMs: 0,
	backgrounded: true,
	ambient: false,
	openedAt: 100,
	...over,
});
const facts = (
	over: Partial<SessionActivityFacts> = {},
): SessionActivityFacts => ({
	runs: [],
	servers: [],
	prompts: { approvals: 0, questions: 0 },
	...over,
});
const monitor = (id: string, over: Partial<TaskRunView> = {}) =>
	run(id, { taskType: "monitor", kind: "monitor", ...over });
const confirmed: GoalPhase = {
	tag: "Confirmed",
	status: { tag: "Active", condition: "tests pass" },
};

/** What a row shows of one session's own facts: its label, background and header count. */
const shows = (input: SessionActivityFacts) => {
	const view = deriveSessionActivity(input);
	const tasks = deriveSessionTasks(input);
	return {
		foreground: view.foreground,
		background: view.background,
		label: view.label,
		work: tasks?.work,
		count: tasks?.tasks.length ?? 0,
		checking: tasks?.checking ?? false,
	};
};

describe("what a session runs", () => {
	it.each([
		["nothing", facts(), "idle", "none", "idle", undefined, 0, false],
		[
			"an input Run",
			facts({ run: { origin: "input" } }),
			"working",
			"none",
			"working",
			undefined,
			0,
			false,
		],
		[
			"a wake Run (4ejl7)",
			facts({ run: { origin: "wake" } }),
			"working",
			"none",
			"working",
			undefined,
			0,
			false,
		],
		[
			"an open work run after the turn",
			facts({ runs: [run("a")] }),
			"idle",
			"work",
			"working",
			"working",
			1,
			false,
		],
		[
			"a monitor run",
			facts({ runs: [monitor("m")] }),
			"idle",
			"monitoring",
			"background",
			"monitoring",
			1,
			false,
		],
		[
			"an ambient run, neither listed nor counted (F11)",
			facts({ runs: [run("a", { ambient: true })] }),
			"idle",
			"none",
			"idle",
			undefined,
			0,
			false,
		],
		[
			"a paused run, neither listed nor counted (F11)",
			facts({ runs: [run("a", { paused: true })] }),
			"idle",
			"none",
			"idle",
			undefined,
			0,
			false,
		],
		[
			"a work run serving its linked server",
			facts({
				runs: [run("w")],
				servers: [{ role: "serving", taskKey: { taskId: "w" } }],
			}),
			"idle",
			"serving",
			"background",
			"monitoring",
			1,
			false,
		],
		[
			"a work run whose linked server is awaited",
			facts({
				runs: [run("w")],
				servers: [{ role: "awaited", taskKey: { taskId: "w" } }],
			}),
			"idle",
			"work",
			"working",
			"working",
			1,
			false,
		],
		[
			"a work run beside another run's server",
			facts({
				runs: [run("w")],
				servers: [{ role: "serving", taskKey: { taskId: "other" } }],
			}),
			"idle",
			"work",
			"working",
			"working",
			1,
			false,
		],
		[
			"a serving server alone, which is no task",
			facts({ servers: [{ role: "serving" }] }),
			"idle",
			"serving",
			"background",
			undefined,
			0,
			false,
		],
		[
			"an awaited server alone",
			facts({ servers: [{ role: "awaited" }] }),
			"idle",
			"work",
			"working",
			"working",
			0,
			false,
		],
		[
			"an ended run",
			facts({ runs: [run("a", { state: "ended", outcome: "completed" })] }),
			"idle",
			"none",
			"idle",
			undefined,
			0,
			false,
		],
		[
			"an Unknown list with no runs (8.3)",
			facts({ listUnknown: true }),
			"idle",
			"unknown",
			"background",
			undefined,
			0,
			true,
		],
		[
			"a checking work run, working but not in the header's count (F11)",
			facts({ runs: [run("a", { checking: true })] }),
			"idle",
			"work",
			"working",
			undefined,
			0,
			true,
		],
		[
			"a checking work run on an Unknown list",
			facts({ listUnknown: true, runs: [run("a", { checking: true })] }),
			"idle",
			"work",
			"working",
			undefined,
			0,
			true,
		],
		[
			"a checking foreground work run",
			facts({ runs: [run("a", { checking: true, backgrounded: false })] }),
			"idle",
			"work",
			"working",
			undefined,
			0,
			false,
		],
		[
			"a stopping work run",
			facts({ runs: [run("a", { state: "stopping" })] }),
			"idle",
			"work",
			"working",
			"working",
			1,
			false,
		],
		[
			"a checking monitor",
			facts({ runs: [monitor("m", { checking: true })] }),
			"idle",
			"unknown",
			"background",
			undefined,
			0,
			true,
		],
		[
			"a checking ambient run",
			facts({ runs: [run("a", { ambient: true, checking: true })] }),
			"idle",
			"none",
			"idle",
			undefined,
			0,
			false,
		],
		[
			"work beats monitoring",
			facts({ runs: [monitor("m"), run("a")] }),
			"idle",
			"work",
			"working",
			"working",
			2,
			false,
		],
		[
			"a goal between turns",
			facts({ goal: confirmed }),
			"idle",
			"none",
			"idle",
			undefined,
			0,
			false,
		],
		[
			"an approval during a Run",
			facts({
				run: { origin: "input" },
				prompts: { approvals: 1, questions: 0 },
			}),
			"working",
			"none",
			"needs-you",
			undefined,
			0,
			false,
		],
		[
			"a question with work running",
			facts({ runs: [run("a")], prompts: { approvals: 0, questions: 2 } }),
			"idle",
			"work",
			"needs-you",
			"working",
			1,
			false,
		],
	] as const)("%s", (_name, input, foreground, background, label, work, count, checking) => {
		expect(shows(input)).toEqual({
			foreground,
			background,
			label,
			work,
			count,
			checking,
		});
	});

	it("names what needs the user, approval first, and carries the goal", () => {
		expect(
			deriveSessionActivity(
				facts({ prompts: { approvals: 1, questions: 1 }, goal: confirmed }),
			),
		).toEqual({
			foreground: "idle",
			background: "none",
			needsYou: "approval",
			label: "needs-you",
			goal: confirmed,
		});
		expect(
			deriveSessionActivity(facts({ prompts: { approvals: 0, questions: 1 } }))
				.needsYou,
		).toBe("reply");
	});

	it("lists open runs in the order they opened, with what each row shows", () => {
		const tasks = deriveSessionTasks(
			facts({
				runs: [
					run("late", { openedAt: 300, detail: "Running tests" }),
					run("agent", {
						taskType: "local_agent",
						kind: "subagent",
						description: "Audit auth",
						openedAt: 100,
						childSessionId: "child",
					}),
					run("inner", {
						openedAt: 200,
						parent: { taskId: "agent" },
					}),
					run("deep", { openedAt: 250, parent: { taskId: "inner" } }),
					run("done", { state: "ended", outcome: "failed", openedAt: 50 }),
				],
			}),
		);
		expect(tasks?.tasks).toEqual([
			{
				id: "agent",
				type: "local_agent",
				kind: "subagent",
				description: "Audit auth",
				firstSeenAt: 100,
				childSessionId: "child",
			},
			{
				id: "inner",
				type: "local_bash",
				kind: "shell",
				description: "inner",
				firstSeenAt: 200,
				parentTaskId: "agent",
			},
			{
				id: "deep",
				type: "local_bash",
				kind: "shell",
				description: "deep",
				firstSeenAt: 250,
				parentTaskId: "inner",
				ancestorTaskIds: ["inner", "agent"],
			},
			{
				id: "late",
				type: "local_bash",
				kind: "shell",
				description: "late",
				firstSeenAt: 300,
				detail: "Running tests",
			},
		]);
	});

	it("a row's ancestors are those of the run that launched it, not of its task's later run", () => {
		const tasks = deriveSessionTasks(
			facts({
				runs: [
					run("helper", {
						key: { taskId: "helper", runId: "r1" },
						parent: { taskId: "first" },
						state: "ended",
						outcome: "completed",
					}),
					run("check", {
						openedAt: 200,
						parent: { taskId: "helper", runId: "r1" },
					}),
					run("helper", {
						key: { taskId: "helper", runId: "r2" },
						parent: { taskId: "second" },
						openedAt: 300,
					}),
				],
			}),
		);
		expect(tasks?.tasks[0]).toMatchObject({
			id: "check",
			ancestorTaskIds: ["helper", "first"],
		});
	});

	it("shows checking runs greyed, never as the session's tasks", () => {
		expect(
			deriveSessionTasks(
				facts({
					runs: [
						run("b", { checking: true, openedAt: 200 }),
						run("a", { checking: true, openedAt: 100 }),
					],
				}),
			),
		).toEqual({
			tasks: [],
			checking: true,
			stale: [
				{
					id: "a",
					type: "local_bash",
					kind: "shell",
					description: "a",
					firstSeenAt: 100,
				},
				{
					id: "b",
					type: "local_bash",
					kind: "shell",
					description: "b",
					firstSeenAt: 200,
				},
			],
		});
	});

	it("names a wake Run by the run that woke it, even once that run ended", () => {
		const watch = run("t1", {
			description: "Watch CI",
			state: "ended",
			outcome: "completed",
		});
		expect(
			deriveSessionTasks(
				facts({
					run: { origin: "wake", wakeTask: { taskId: "t1" } },
					runs: [watch],
				}),
			),
		).toEqual({ tasks: [], wakeRun: { task: "Watch CI" } });
		expect(
			deriveSessionTasks(
				facts({
					run: { origin: "wake", wakeTask: { taskId: "gone" } },
					runs: [watch],
				}),
			),
		).toEqual({ tasks: [], wakeRun: {} });
		expect(
			deriveSessionTasks(facts({ run: { origin: "input" }, runs: [watch] })),
		).toBeUndefined();
	});
});

describe("what a row's status reads", () => {
	const view = (over: Partial<SessionActivityFacts>) =>
		deriveSessionActivity(facts(over));
	const idle = view({});
	const working = view({ run: { origin: "input" } });
	const workOnly = view({ runs: [run("a")] });
	const calm = view({ runs: [monitor("m")] });
	const asking = view({ prompts: { approvals: 1, questions: 0 } });

	it("is busy only while the session's own Run is active, and retry only then", () => {
		expect(rowStatus(undefined)).toBe("idle");
		expect(rowStatus(idle)).toBe("idle");
		expect(rowStatus(workOnly)).toBe("idle");
		expect(rowStatus(working)).toBe("busy");
		expect(rowStatus(working, true)).toBe("retry");
		expect(rowStatus(workOnly, true)).toBe("idle");
	});

	it.each([
		["no members", idle, [], "idle"],
		["background work alone", workOnly, [], "working"],
		["a working child", idle, [{ activity: working }], "working"],
		[
			"a working background agent child reads calm",
			idle,
			[{ activity: working, backgroundChild: true }],
			"background",
		],
		// Prompts roll up as counts, so a prompt never hides a member's working turn.
		[
			"a prompt rolls up as what runs",
			asking,
			[{ activity: working }],
			"working",
		],
		["a prompt alone rolls up idle", asking, [], "idle"],
		["a calm child", idle, [{ activity: calm }], "background"],
		["own working over a calm child", working, [{ activity: calm }], "working"],
	] as const)("rolls up %s", (_name, own, members, label) => {
		expect(rollUpActivity(own, members)).toBe(label);
	});

	const row = (approvals: number, questions: number, errored: boolean) => ({
		approvals,
		questions,
		errored,
		unread: true,
	});
	it.each([
		["an approval", row(1, 1, true), "working", "needs-approval"],
		["a question", row(0, 1, true), "working", "needs-reply"],
		["an error", row(0, 0, true), "working", "error"],
		["work", row(0, 0, false), "working", "working"],
		["background", row(0, 0, false), "background", "monitoring"],
		["an unread end", row(0, 0, false), "idle", "done-unread"],
		["nothing", { ...row(0, 0, false), unread: false }, "idle", "idle"],
	] as const)("attention reads %s first", (_name, facts, running, attention) => {
		expect(rowAttention(facts, running)).toBe(attention);
	});

	it("re-reads a stored row's running tiers from what runs now", () => {
		expect(runningAttention("working", true)).toBe("working");
		expect(runningAttention("background", true)).toBe("monitoring");
		expect(runningAttention("idle", true)).toBe("done-unread");
		expect(runningAttention("idle", false)).toBe("idle");
	});
});

describe("why a session is busy", () => {
	/** A row as the session list builds it from Session Activity's results. */
	const rowOf = (
		input: SessionActivityFacts,
		extra: Partial<SessionInfo> = {},
		members: Parameters<typeof rollUpActivity>[1] = [],
	) => {
		const activity = deriveSessionActivity(input);
		const tasks = deriveSessionTasks(input);
		const running = rollUpActivity(activity, members);
		return {
			activity,
			...(running === "working" ? { processing: true } : {}),
			attention: rowAttention(
				{ ...input.prompts, errored: false, unread: false },
				running,
			),
			pendingPermissionCount: input.prompts.approvals,
			pendingQuestionCount: input.prompts.questions,
			...(tasks?.tasks.length ? { backgroundTasks: tasks.tasks } : {}),
			...(tasks?.stale ? { staleTasks: tasks.stale } : {}),
			...(tasks?.wakeRun ? { wakeRun: tasks.wakeRun } : {}),
			...extra,
		};
	};
	const working = deriveSessionActivity(facts({ run: { origin: "input" } }));

	it("opens only while the row reads busy", () => {
		expect(busyReasons(rowOf(facts()), 0)).toBeUndefined();
		expect(
			busyReasons(
				rowOf(facts({ runs: [run("a")] }), { attention: "error" }),
				0,
			),
		).toBeUndefined();
		expect(busyReasons({ attention: "working" }, 0)).toBeUndefined();
	});

	it("names the prompts, then the Run with what queues behind it", () => {
		expect(
			busyReasons(
				rowOf(
					facts({
						run: { origin: "input" },
						prompts: { approvals: 1, questions: 2 },
					}),
				),
				3,
			),
		).toEqual([
			{ kind: "needs-you", approvals: 1, questions: 2 },
			{ kind: "run", origin: "input", queued: 3 },
		]);
		expect(
			busyReasons(
				rowOf(
					facts({
						run: { origin: "wake", wakeTask: { taskId: "t1" } },
						runs: [run("t1", { description: "Watch CI", state: "ended" })],
					}),
				),
				0,
			),
		).toEqual([{ kind: "run", origin: "wake", task: "Watch CI", queued: 0 }]);
	});

	it("lists the background runs and servers behind the header's count", () => {
		const row = rowOf(
			facts({
				runs: [
					run("w", {
						description: "Dev server",
						kind: "workflow",
						openedAt: 7,
					}),
				],
				servers: [{ role: "serving", taskKey: { taskId: "w" } }],
			}),
			{
				servers: [
					{
						port: 3000,
						pid: 1,
						startedAt: 9,
						command: "node server.js",
						cwd: "/w",
						source: "declared",
						role: "serving",
					},
				],
			},
		);
		expect(row.attention).toBe("monitoring");
		expect(busyReasons(row, 0)).toEqual([
			{
				kind: "background",
				activity: "serving",
				tasks: [{ label: "(workflow): Dev server", since: 7 }],
				servers: [{ label: "node server.js :3000", since: 9 }],
			},
		]);
	});

	it("shows checking with the last known runs greyed", () => {
		const stale = [{ label: "(shell): a", since: 4 }];
		const row = rowOf(
			facts({ runs: [run("a", { checking: true, openedAt: 4 })] }),
		);
		expect(row.attention).toBe("working");
		expect(busyReasons(row, 0)).toEqual([{ kind: "checking", stale }]);
		// A live run beside it keeps its own reason.
		expect(
			busyReasons(
				rowOf(
					facts({
						runs: [
							run("a", { checking: true, openedAt: 4 }),
							run("b", { openedAt: 5 }),
						],
					}),
				),
				0,
			),
		).toEqual([
			{
				kind: "background",
				activity: "work",
				tasks: [{ label: "(shell): b", since: 5 }],
				servers: [],
			},
			{ kind: "checking", stale },
		]);
	});

	it("names members only when they raise the glyph above the row's own activity", () => {
		expect(busyReasons(rowOf(facts(), {}, [{ activity: working }]), 0)).toEqual(
			[{ kind: "members" }],
		);
		expect(
			busyReasons(
				rowOf(facts({ run: { origin: "input" } }), {}, [{ activity: working }]),
				0,
			),
		).toEqual([{ kind: "run", origin: "input", queued: 0 }]);
		expect(
			busyReasons(
				rowOf(facts(), {}, [{ activity: working, backgroundChild: true }]),
				0,
			),
		).toEqual([{ kind: "members" }]);
	});
});
