// Failure modes: a large transcript hides its active goal; chunk boundaries split
// JSON or UTF-8; a clear exposes an older active goal; a cleared sentinel is
// mistaken for completion; an active sentinel incorrectly settles the goal.
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ClaudeGoalTracker,
	isGoalClearRecord,
	readClaudeGoalStatus,
} from "../../../../src/lib/provider/claude/claude-goal-tracker.js";
import { configuredClaudeConfigDir } from "../../../../src/lib/provider/claude/claude-sdk-env.js";
import type { SDKMessage } from "../../../../src/lib/provider/claude/types.js";
import { partialFake } from "../../../helpers/partial-fake.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function readTranscript(entries: readonly unknown[]) {
	return readRawTranscript(
		entries.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

function readRawTranscript(text: string) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-goal-status-")));
	roots.push(root);
	const configDir = configuredClaudeConfigDir(join(root, "account"));
	const directory = join(
		configDir.path,
		"projects",
		root.replace(/[^a-zA-Z0-9]/g, "-"),
	);
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "sdk-session.jsonl"), text);
	return readClaudeGoalStatus({
		workspaceRoot: root,
		sdkSessionId: "sdk-session",
		configDir,
	});
}

const goal = {
	condition: "Ship the feature",
	iterations: 2,
	setAt: 1,
	tokensAtStart: 10,
};

const clearRecords = [
	{
		type: "user",
		message: {
			role: "user",
			content:
				"<command-name>/goal</command-name>\n <command-message>goal</command-message>\n <command-args>clear</command-args>",
		},
	},
	{
		type: "system",
		subtype: "local_command",
		content:
			"<local-command-stdout>Goal cleared: Ship the feature</local-command-stdout>",
		commandRun: { command: "goal", args: "clear" },
	},
] as const;

describe("readClaudeGoalStatus", () => {
	it("finds the latest goal before more than 64 KB of later transcript records", async () => {
		const status = { met: false, sentinel: true, condition: "Ship 🍌" };
		await expect(
			readTranscript([
				{ attachment: { type: "goal_status", met: true, condition: "Old" } },
				{ attachment: { type: "goal_status", ...status } },
				{ type: "assistant", message: { content: "🍌".repeat(40_000) } },
			]),
		).resolves.toEqual(status);
	});

	it("reads a goal record spanning several chunks without breaking UTF-8", async () => {
		const status = {
			met: false,
			condition: "Ship 🍌".repeat(16_000),
			reason: "Keep working",
			judgeModel: "  judge  ",
		};
		await expect(
			readTranscript([
				{ attachment: { type: "goal_status", ...status } },
				{ type: "assistant", message: { content: "later" } },
			]),
		).resolves.toEqual({ ...status, judgeModel: "judge" });
	});

	it.each(
		clearRecords,
	)("treats a $type goal clear record as no active goal", async (clear) => {
		await expect(
			readTranscript([
				{ attachment: { type: "goal_status", met: false, sentinel: true } },
				clear,
			]),
		).resolves.toEqual({ met: true, sentinel: true });
	});

	it("keeps a goal set after an earlier clear", async () => {
		const status = { met: false, sentinel: true, condition: "New goal" };
		await expect(
			readTranscript([
				...clearRecords,
				{ attachment: { type: "goal_status", ...status } },
			]),
		).resolves.toEqual(status);
	});

	it("keeps the clear sentinel instead of returning the prior active goal", async () => {
		const status = { met: true, sentinel: true, condition: goal.condition };
		await expect(
			readTranscript([
				{ attachment: { type: "goal_status", ...status, met: false } },
				{ attachment: { type: "goal_status", ...status } },
			]),
		).resolves.toEqual(status);
	});
});

describe("ClaudeGoalTracker", () => {
	it.each(
		clearRecords,
	)("clears inherited goal state for a $type goal clear record", (clear) => {
		const tracker = new ClaudeGoalTracker("fork", {
			sessionId: "source",
			goal,
		});
		const change = tracker.observe(
			partialFake<SDKMessage>({ ...clear, uuid: "clear" } as never),
			10,
		);
		expect(change).toMatchObject({
			goal: null,
			ended: "cleared",
			endedGoal: goal,
		});
		expect(tracker.goal).toBeNull();
		expect(tracker.unsettledGoal).toBeNull();
	});

	it("treats a met sentinel as clearing, without marking the goal met", () => {
		const tracker = new ClaudeGoalTracker("fork", {
			sessionId: "source",
			goal,
		});
		expect(
			tracker.settle({ met: true, sentinel: true, condition: goal.condition }),
		).toMatchObject({
			goal: null,
			ended: "cleared",
			endedGoal: goal,
		});
		expect(tracker.unsettledGoal).toBeNull();
	});

	it("does not settle an active sentinel", () => {
		const tracker = new ClaudeGoalTracker("session", {
			sessionId: "session",
			goal,
		});
		expect(tracker.settle({ met: false, sentinel: true })).toBeUndefined();
		expect(tracker.goal).toEqual(goal);
	});
});

// Pins for each goal fact the tracker reads from SDK messages and transcripts.
const sdk = (message: object): SDKMessage =>
	partialFake<SDKMessage>(message as never);

const synthetic = (text: string, uuid = "u1") =>
	sdk({
		type: "assistant",
		uuid,
		parent_tool_use_id: null,
		message: { model: "<synthetic>", content: [{ type: "text", text }] },
	});

const activeGoal = (value: object | null, uuid = "a1") =>
	sdk({ type: "active_goal", uuid, value });

const tracking = (initial: NonNullable<ClaudeGoalTracker["goal"]> = goal) =>
	new ClaudeGoalTracker("s", { sessionId: "s", goal: initial });

describe("isGoalClearRecord", () => {
	it.each([
		["a non-record", "clear"],
		[
			"another local command",
			{
				type: "system",
				subtype: "local_command",
				commandRun: { command: "goal", args: "status" },
			},
		],
		[
			"a local command without its command",
			{ type: "system", subtype: "local_command" },
		],
		[
			"a non-synthetic cleared reply",
			{
				type: "assistant",
				message: { model: "m", content: "Goal cleared: x" },
			},
		],
		[
			"a synthetic reply with block content",
			{ type: "assistant", message: { model: "<synthetic>", content: [] } },
		],
		["an assistant without a message", { type: "assistant", message: "x" }],
		[
			"a /goal command without clear",
			{
				type: "user",
				message: {
					content:
						"<command-name>/goal</command-name><command-args>x</command-args>",
				},
			},
		],
		[
			"clear args for another command",
			{
				type: "user",
				message: {
					content:
						"<command-name>/other</command-name><command-args>clear</command-args>",
				},
			},
		],
		["a user block message", { type: "user", message: { content: [] } }],
		["a user without a message", { type: "user" }],
		[
			"another record type",
			{ type: "result", message: { content: "Goal cleared: x" } },
		],
	])("is false for %s", (_name, entry) => {
		expect(isGoalClearRecord(entry)).toBe(false);
	});

	it.each([
		[
			"an assistant local command",
			{
				type: "assistant",
				message: { model: "m", content: "" },
				local_command_run: { command: "goal", args: "clear" },
			},
		],
		[
			"a synthetic cleared reply",
			{
				type: "assistant",
				message: { model: "<synthetic>", content: "Goal cleared: x" },
			},
		],
		[
			"a spaced /goal clear command",
			{
				type: "user",
				message: {
					content:
						"<command-name> /goal </command-name><command-args> clear </command-args>",
				},
			},
		],
	])("is true for %s", (_name, entry) => {
		expect(isGoalClearRecord(entry)).toBe(true);
	});
});

describe("readClaudeGoalStatus edges", () => {
	it("rejects a blank config directory before touching the transcript", async () => {
		await expect(
			readClaudeGoalStatus({
				workspaceRoot: "/does/not/exist",
				sdkSessionId: "s",
				configDir: configuredClaudeConfigDir("  "),
			}),
		).rejects.toMatchObject({
			message: "Claude config directory must be non-empty",
		});
	});

	it("skips blank, malformed and unrelated lines to the latest status", async () => {
		const status = JSON.stringify({
			attachment: {
				type: "goal_status",
				met: false,
				sentinel: "yes",
				failed: true,
				condition: "c",
				reason: "r",
				judgeModel: "   ",
			},
		});
		await expect(
			readRawTranscript(
				[
					status,
					"{not json",
					"",
					"   ",
					JSON.stringify({ attachment: { type: "other", met: true } }),
					JSON.stringify({ attachment: "goal_status" }),
					JSON.stringify(["array"]),
					"",
				].join("\n"),
			),
		).resolves.toEqual({
			met: false,
			failed: true,
			condition: "c",
			reason: "r",
		});
	});

	it("stops at the latest status when it has no met flag", async () => {
		await expect(
			readTranscript([
				{ attachment: { type: "goal_status", met: true, condition: "old" } },
				{ attachment: { type: "goal_status", met: "yes" } },
			]),
		).resolves.toBeUndefined();
	});

	it("reads no status from a transcript without one", async () => {
		await expect(
			readTranscript([{ type: "assistant", message: { content: "x" } }]),
		).resolves.toBeUndefined();
		await expect(readRawTranscript("")).resolves.toBeUndefined();
	});

	it("finds a status in the first chunk behind many small later lines", async () => {
		const later = Array.from({ length: 4000 }, (_, index) => ({
			type: "user",
			index,
		}));
		await expect(
			readTranscript([
				{ attachment: { type: "goal_status", met: true } },
				...later,
			]),
		).resolves.toEqual({ met: true });
	});
});

describe("ClaudeGoalTracker.observe", () => {
	it("drops the stored reply correlation", () => {
		const tracker = new ClaudeGoalTracker("fork", {
			sessionId: "source",
			goal,
			replyTo: "cmd",
		});
		expect(tracker.facts).toEqual({ sessionId: "fork", goal });
		expect(new ClaudeGoalTracker("x").facts).toEqual({
			sessionId: "x",
			goal: null,
		});
	});

	it("reads an active goal with its judge and last reason", () => {
		const tracker = new ClaudeGoalTracker("s");
		expect(
			tracker.observe(
				activeGoal({
					condition: "c",
					iterations: 3,
					set_at: 5,
					tokens_at_start: 7,
					judge_model: " judge ",
					last_reason: "why",
				}),
				0,
			),
		).toEqual({
			sessionId: "s",
			goal: {
				condition: "c",
				iterations: 3,
				setAt: 5,
				tokensAtStart: 7,
				judgeModel: "judge",
				lastReason: "why",
			},
		});
	});

	it("drops a blank judge rather than keeping the previous one", () => {
		const tracker = tracking({ ...goal, judgeModel: "old" });
		expect(
			tracker.observe(
				activeGoal({
					condition: goal.condition,
					iterations: 4,
					set_at: goal.setAt,
					tokens_at_start: goal.tokensAtStart,
					judge_model: "  ",
				}),
				0,
			),
		).toStrictEqual({ sessionId: "s", goal: { ...goal, iterations: 4 } });
	});

	it("keeps the previous judge only for the same goal", () => {
		const value = {
			condition: goal.condition,
			iterations: 4,
			set_at: goal.setAt,
			tokens_at_start: goal.tokensAtStart,
		};
		expect(
			tracking({ ...goal, judgeModel: "old" }).observe(activeGoal(value), 0)
				?.goal,
		).toEqual({ ...goal, iterations: 4, judgeModel: "old" });
		expect(
			tracking({ ...goal, judgeModel: "old" }).observe(
				activeGoal({ ...value, set_at: 99 }),
				0,
			)?.goal,
		).toEqual({ ...goal, iterations: 4, setAt: 99 });
		expect(
			tracking({ ...goal, judgeModel: "old" }).observe(
				activeGoal({ ...value, condition: "other" }),
				0,
			)?.goal,
		).toEqual({ ...goal, iterations: 4, condition: "other" });
	});

	it("ends an active goal without settling it, and ignores a null one with no goal", () => {
		const tracker = tracking();
		expect(tracker.observe(activeGoal(null), 0)).toEqual({
			sessionId: "s",
			goal: null,
			endedGoal: goal,
		});
		expect(tracker.unsettledGoal).toEqual(goal);
		expect(new ClaudeGoalTracker("s").observe(activeGoal(null), 0)).toBe(
			undefined,
		);
	});

	it("observes each message id once", () => {
		const tracker = new ClaudeGoalTracker("s");
		expect(tracker.observe(synthetic("Goal set: a", "same"), 0)).toBeDefined();
		expect(
			tracker.observe(synthetic("Goal set: b", "same"), 0),
		).toBeUndefined();
		expect(tracker.goal?.condition).toBe("a");
	});

	it("sets a goal from its synthetic reply", () => {
		vi.spyOn(Date, "now").mockReturnValue(42);
		expect(
			new ClaudeGoalTracker("s").observe(synthetic("Goal set: Ship it"), 9),
		).toEqual({
			sessionId: "s",
			goal: {
				condition: "Ship it",
				iterations: 0,
				setAt: 42,
				tokensAtStart: 9,
			},
		});
	});

	it("clears from a cleared reply, and from No goal set only with a goal", () => {
		vi.spyOn(Date, "now").mockReturnValue(42);
		const cleared = {
			sessionId: "s",
			goal: null,
			ended: "cleared",
			endedGoal: goal,
			endedAt: 42,
		};
		expect(tracking().observe(synthetic("Goal cleared: x"), 0)).toEqual(
			cleared,
		);
		expect(tracking().observe(synthetic("No goal set"), 0)).toEqual(cleared);
		expect(
			new ClaudeGoalTracker("s").observe(synthetic("No goal set"), 0),
		).toBeUndefined();
	});

	it("reads a goal status reply, keeping the same goal's start", () => {
		vi.spyOn(Date, "now").mockReturnValue(42);
		const judged = { ...goal, judgeModel: "j" };
		expect(
			tracking(judged).observe(
				synthetic(
					`Goal active: ${goal.condition} (5 turns)\nLast check: nearly`,
				),
				99,
			)?.goal,
		).toEqual({ ...judged, iterations: 5, lastReason: "nearly" });
		expect(
			tracking(judged).observe(
				synthetic("Goal active: Other\ngoal (6 turns)\nsomething else"),
				99,
			)?.goal,
		).toEqual({
			condition: "Other\ngoal",
			iterations: 6,
			setAt: 42,
			tokensAtStart: 99,
		});
		expect(
			new ClaudeGoalTracker("s").observe(
				synthetic("Goal active: x (1 turns)"),
				3,
			)?.goal,
		).toEqual({ condition: "x", iterations: 1, setAt: 42, tokensAtStart: 3 });
	});

	it("ignores other synthetic text, real replies, subagent and other messages", () => {
		const tracker = tracking();
		expect(tracker.observe(synthetic("Goal active: x"), 0)).toBeUndefined();
		expect(tracker.observe(synthetic("hello"), 0)).toBeUndefined();
		expect(
			tracker.observe(
				sdk({
					type: "assistant",
					uuid: "r",
					parent_tool_use_id: null,
					message: { model: "claude", content: "Goal set: x" },
				}),
				0,
			),
		).toBeUndefined();
		expect(
			tracker.observe(
				sdk({
					type: "assistant",
					uuid: "t",
					parent_tool_use_id: "tool",
					message: { model: "<synthetic>", content: "Goal set: x" },
				}),
				0,
			),
		).toBeUndefined();
		expect(
			tracker.observe(sdk({ type: "result", uuid: "z" }), 0),
		).toBeUndefined();
		expect(tracker.goal).toEqual(goal);
	});

	it("counts a synthetic stop-hook check against the current goal", () => {
		const feedback = (text: string, isSynthetic = true) =>
			sdk({
				type: "user",
				uuid: text,
				isSynthetic,
				parent_tool_use_id: null,
				message: {
					content: [
						{ type: "image" },
						{ type: "text", text: "Stop hook feedback:" },
						{ type: "text", text },
					],
				},
			});
		const check = `[${goal.condition}]: keep going`;
		expect(tracking().observe(feedback(check), 0)).toEqual({
			sessionId: "s",
			goal: { ...goal, iterations: 3, lastReason: "keep going" },
		});
		expect(tracking().observe(feedback(check, false), 0)).toBeUndefined();
		expect(tracking().observe(feedback("[Other]: x"), 0)).toBeUndefined();
		expect(
			new ClaudeGoalTracker("s").observe(feedback(check), 0),
		).toBeUndefined();
	});
});

describe("ClaudeGoalTracker.settle", () => {
	it("ignores a status without a goal or for another goal", () => {
		expect(new ClaudeGoalTracker("s").settle({ met: true })).toBeUndefined();
		expect(
			tracking().settle({ met: true, condition: "other" }),
		).toBeUndefined();
	});

	it("pauses a failed check, with its reason or a default", () => {
		expect(
			tracking().settle({ met: false, failed: true, judgeModel: "j" }),
		).toEqual({
			sessionId: "s",
			goal: { ...goal, judgeModel: "j" },
			pausedReason: "Goal check failed",
		});
		expect(
			tracking().settle({ met: false, failed: true, reason: "quota" }),
		).toEqual({ sessionId: "s", goal, pausedReason: "quota" });
	});

	it("records an unmet check only when it names the judge", () => {
		expect(tracking().settle({ met: false })).toBeUndefined();
		expect(
			tracking().settle({
				met: false,
				condition: goal.condition,
				judgeModel: "j",
			}),
		).toEqual({ sessionId: "s", goal: { ...goal, judgeModel: "j" } });
	});

	it("ends a met goal, counting the final check", () => {
		vi.spyOn(Date, "now").mockReturnValue(42);
		expect(tracking().settle({ met: true, reason: "done" })).toEqual({
			sessionId: "s",
			goal: null,
			ended: "met",
			endedGoal: { ...goal, iterations: 3, lastReason: "done" },
			endedAt: 42,
		});
		expect(tracking().settle({ met: true })?.endedGoal).toEqual({
			...goal,
			iterations: 3,
		});
	});

	it("settles the goal an active_goal clear left unsettled, once", () => {
		const tracker = tracking();
		tracker.observe(activeGoal(null), 0);
		expect(tracker.settle({ met: true })?.ended).toBe("met");
		expect(tracker.unsettledGoal).toBeNull();
		expect(tracker.settle({ met: true })).toBeUndefined();
	});
});

describe("ClaudeGoalTracker pause and resume", () => {
	it("pauses and resumes only a goal, reporting only changes", () => {
		expect(new ClaudeGoalTracker("s").pause("x")).toBeUndefined();
		const tracker = tracking();
		expect(tracker.resume()).toBeUndefined();
		expect(tracker.pause("limit")).toEqual({
			sessionId: "s",
			goal,
			pausedReason: "limit",
		});
		expect(tracker.pause("limit")).toBeUndefined();
		expect(tracker.resume()).toEqual({ sessionId: "s", goal });
		expect(tracker.resume()).toBeUndefined();
	});

	it("reports a change in any goal field", () => {
		for (const change of [
			{ condition: "x" },
			{ iterations: 9 },
			{ setAt: 9 },
			{ tokensAtStart: 9 },
			{ lastReason: "x" },
			{ judgeModel: "x" },
		]) {
			const tracker = tracking();
			expect(
				tracker.observe(
					activeGoal({
						condition: goal.condition,
						iterations: goal.iterations,
						set_at: goal.setAt,
						tokens_at_start: goal.tokensAtStart,
					}),
					0,
				),
				"same goal",
			).toBeUndefined();
			const next = { ...goal, ...change };
			expect(
				tracker.observe(
					activeGoal(
						{
							condition: next.condition,
							iterations: next.iterations,
							set_at: next.setAt,
							tokens_at_start: next.tokensAtStart,
							...("lastReason" in next ? { last_reason: next.lastReason } : {}),
							...("judgeModel" in next ? { judge_model: next.judgeModel } : {}),
						},
						"changed",
					),
					0,
				)?.goal,
				JSON.stringify(change),
			).toEqual(next);
		}
	});
});
