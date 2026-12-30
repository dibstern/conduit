// Session Activity (hyx7k.1): the one module that derives what a session row shows, from the Run
// Ledger's Task Run view, the linked servers, the active Run and the open prompts.
// Failure modes: a work run reads calm, or a monitor, ambient or serving run reads working; an
// awaited server reads calm; an ended run still counts; a checking or stopping work run reads calm
// (F11); a paused or ambient run counts; an Unknown list with no runs reads idle; a wake Run loses
// its task's name once the task ends; needs-you hides what runs; background work alone makes the row
// busy; what needs the user leaves its priority order.
import { describe, expect, it } from "vitest";
import {
	deriveSessionActivity,
	rowAttention,
	rowStatus,
	type SessionActivityFacts,
	type TaskRunView,
	wakeRunOf,
} from "../../../src/lib/session/session-activity-view.js";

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

describe("what a session runs", () => {
	it.each([
		["nothing", facts(), "idle", "none", "idle"],
		[
			"an input Run",
			facts({ run: { origin: "input" } }),
			"working",
			"none",
			"working",
		],
		[
			"a wake Run (4ejl7)",
			facts({ run: { origin: "wake" } }),
			"working",
			"none",
			"working",
		],
		[
			"an open work run after the turn",
			facts({ runs: [run("a")] }),
			"idle",
			"work",
			"working",
		],
		[
			"a monitor run",
			facts({ runs: [monitor("m")] }),
			"idle",
			"monitoring",
			"background",
		],
		[
			"an ambient run, neither listed nor counted (F11)",
			facts({ runs: [run("a", { ambient: true })] }),
			"idle",
			"none",
			"idle",
		],
		[
			"a paused run, neither listed nor counted (F11)",
			facts({ runs: [run("a", { paused: true })] }),
			"idle",
			"none",
			"idle",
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
		],
		[
			"a serving server alone, which is no task",
			facts({ servers: [{ role: "serving" }] }),
			"idle",
			"serving",
			"background",
		],
		[
			"an awaited server alone",
			facts({ servers: [{ role: "awaited" }] }),
			"idle",
			"work",
			"working",
		],
		[
			"an ended run",
			facts({ runs: [run("a", { state: "ended", outcome: "completed" })] }),
			"idle",
			"none",
			"idle",
		],
		[
			"an Unknown list with no runs (8.3)",
			facts({ listUnknown: true }),
			"idle",
			"unknown",
			"background",
		],
		[
			"a checking work run, working but not in the header's count (F11)",
			facts({ runs: [run("a", { checking: true })] }),
			"idle",
			"work",
			"working",
		],
		[
			"a checking work run on an Unknown list",
			facts({ listUnknown: true, runs: [run("a", { checking: true })] }),
			"idle",
			"work",
			"working",
		],
		[
			"a checking foreground work run",
			facts({ runs: [run("a", { checking: true, backgrounded: false })] }),
			"idle",
			"work",
			"working",
		],
		[
			"a stopping work run",
			facts({ runs: [run("a", { state: "stopping" })] }),
			"idle",
			"work",
			"working",
		],
		[
			"a checking monitor",
			facts({ runs: [monitor("m", { checking: true })] }),
			"idle",
			"unknown",
			"background",
		],
		[
			"a checking ambient run",
			facts({ runs: [run("a", { ambient: true, checking: true })] }),
			"idle",
			"none",
			"idle",
		],
		[
			"work beats monitoring",
			facts({ runs: [monitor("m"), run("a")] }),
			"idle",
			"work",
			"working",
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
		],
		[
			"a question with work running",
			facts({ runs: [run("a")], prompts: { approvals: 0, questions: 2 } }),
			"idle",
			"work",
			"needs-you",
		],
	] as const)("%s", (_name, input, foreground, background, label) => {
		expect(deriveSessionActivity(input)).toMatchObject({
			foreground,
			background,
			label,
		});
	});

	it("names what needs the user, approval first", () => {
		expect(
			deriveSessionActivity(facts({ prompts: { approvals: 1, questions: 1 } })),
		).toEqual({
			foreground: "idle",
			background: "none",
			needsYou: "approval",
			label: "needs-you",
		});
		expect(
			deriveSessionActivity(facts({ prompts: { approvals: 0, questions: 1 } }))
				.needsYou,
		).toBe("reply");
	});

	it("names a wake Run by the run that woke it, even once that run ended", () => {
		const watch = run("t1", {
			description: "Watch CI",
			state: "ended",
			outcome: "completed",
		});
		const woken = (taskId: string) =>
			wakeRunOf({
				run: { origin: "wake", wakeTask: { taskId } },
				runs: [watch],
			});
		expect(woken("t1")).toEqual({ task: "Watch CI" });
		expect(woken("gone")).toEqual({});
		expect(
			wakeRunOf({ run: { origin: "input" }, runs: [watch] }),
		).toBeUndefined();
	});
});

describe("what a row keeps of its own", () => {
	it("is busy only while the session's own Run is active, and retry only then", () => {
		expect(rowStatus(false, false)).toBe("idle");
		expect(rowStatus(false, true)).toBe("idle");
		expect(rowStatus(true, false)).toBe("busy");
		expect(rowStatus(true, true)).toBe("retry");
	});

	it.each([
		["an approval", 1, 1, true, true, "needs-approval"],
		["a question", 0, 1, true, true, "needs-reply"],
		["an error", 0, 0, true, true, "error"],
		["an unread end", 0, 0, false, true, "done-unread"],
		["nothing", 0, 0, false, false, "idle"],
	] as const)("attention reads %s first", (_name, approvals, questions, errored, unread, attention) => {
		expect(rowAttention({ approvals, questions, errored, unread })).toBe(
			attention,
		);
	});
});
