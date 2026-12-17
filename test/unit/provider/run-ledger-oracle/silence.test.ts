/**
 * The silence deadline (D64, CONTRACT.md 3.7): the reference and the decider agree at every step,
 * and the reference keeps the rule's promises.
 *
 * How it could fail, written before the code:
 * 1. Early: a notice before 2 minutes of silence, counted from the launch, the last activity or
 *    the last answer.
 * 2. Twice: one silence noticed at two alarms, or at a spurious alarm after a notice.
 * 3. While waiting: a notice while a permission or question is Pending.
 * 4. After a sleep: a fire past its tolerance posts a stale notice instead of counting afresh.
 * 5. Spinning: after a notice the deadline stays at now, so the alarm fires in a loop, instead of
 *    the dormant cadence.
 * 6. Lost: a restart refolds the records and the deadline is gone or moved.
 * 7. Old logs: a log decided without `policy.silence` gains a deadline (the rest of this folder
 *    runs without it and asserts Running has none).
 * 8. Drift: the decider and the reference disagree on a notice or on alarmAt.
 * Open tools (5dwwx.4):
 * 9. Held: an open tool lets the model's 2 minutes post, or a tool is noticed before 30 minutes
 *    without progress, counted from its last progress, its start or the floor.
 * 10. Hidden: one tool's progress keeps a parallel quiet tool from its own notice.
 * 11. Missed: a tool that resumes and hangs again, or one started during the dormant cadence, is
 *     never noticed; or the model's 2 minutes do not count from the last tool's close.
 * 12. Unnamed: a tool notice that does not name the tool and its times.
 * Withdrawal (5dwwx.32.2):
 * 13. Kept: activity after a model notice leaves it outstanding, or withdraws it twice.
 * 14. Stacked: a second model notice leaves the first shown.
 * 15. Stopped: the Run's end, or activity after it, withdraws the notice.
 * 16. Forgotten: a re-arm (late fire, answer) or a restart loses the outstanding notice.
 * Tool notices (5dwwx.32.3):
 * 17. Crossed: a parallel tool's progress or end, or activity naming no tool, withdraws a tool notice.
 * 18. Pinged: a Task row's own progress withdraws its notice, or its subagent's progress does not.
 * 19. Drift: the decider and the reference withdraw different notices for one activity.
 */
import fc from "fast-check";
import { assert, describe, expect, it } from "vitest";
import type {
	DecideContext,
	SendToken,
	SilenceReading,
} from "../../../../src/lib/provider/run-ledger/run-ledger-model.js";
import { policy } from "./harness.js";
import { Driver, fire, observe, running, step, terminal } from "./scenarios.js";

const silence = {
	modelMs: 120_000,
	toolMs: 1_800_000,
	dormantMs: 1_800_000,
	lateMs: 60_000,
};
const silencePolicy: DecideContext["policy"] = { ...policy, silence };
const providers = ["claude", "codex", "cursor", "opencode"] as const;

const alarm = (
	d: Driver,
	at: number,
	reading: SilenceReading | number | undefined = undefined,
) =>
	step(
		d,
		{
			verb: "settle",
			settlement: {
				kind: "alarm_fired",
				...(reading === undefined
					? {}
					: {
							reading:
								typeof reading === "number"
									? { lastActivityAt: reading }
									: reading,
						}),
			},
		},
		at,
	);
const tool = (toolId: string, startedAt: number, quietSince = startedAt) => ({
	toolId,
	name: "Bash",
	startedAt,
	quietSince,
});
/** Fires each alarm before `until` with the reading `at` gives, and returns the silences noticed. */
const fireUntil = (
	d: Driver,
	until: number,
	reading: (at: number) => SilenceReading,
) => {
	const noticed: { at: number; silences: ReturnType<typeof silences> }[] = [];
	for (let at = d.alarmAt; at !== undefined && at < until; at = d.alarmAt) {
		const found = silences(alarm(d, at, reading(at)));
		if (found.length > 0) noticed.push({ at, silences: found });
	}
	return noticed;
};
const silences = (decision: ReturnType<typeof step>) =>
	decision.tag === "Accepted" ? decision.silences : [];
const withdrawn = (decision: ReturnType<typeof step>) =>
	decision.tag === "Accepted" ? decision.withdrawn : [];
const activity = (d: Driver, at?: number) => step(d, { verb: "activity" }, at);
const toolActivity = (d: Driver, id: string, ended: boolean) =>
	step(d, { verb: "activity", tool: { id, ended } });
const subagentActivity = (d: Driver, subagent: string) =>
	step(d, { verb: "activity", subagent });
const askQuestion = (d: Driver, token: SendToken, interactionId: string) =>
	observe(d, token, {
		kind: "interaction_requested",
		interactionId,
		interactionKind: "question",
	});
const answer = (d: Driver, interactionId: string, at: number) =>
	step(
		d,
		{
			verb: "control",
			control: {
				kind: "answer",
				commandId: `answer-${interactionId}`,
				interactionId,
				answer: "yes",
			},
		},
		at,
	);
const pending = (d: Driver) =>
	d.view().interactions.some((item) => item.tag === "Pending");

describe.each(providers)("%s silence deadline (D64)", (provider) => {
	const silent = () => {
		const d = new Driver(provider, "decider", undefined, true, silencePolicy);
		const start = d.now;
		const { runId, token } = running(d);
		return { d, start, runId, token };
	};

	it("a run silent for 2 minutes gets exactly one notice, then checks at the dormant cadence", () => {
		const { d, start, runId } = silent();
		const at = d.alarmAt;
		assert(at !== undefined, "a Running Run owns a silence deadline");
		expect(at - start).toBeGreaterThanOrEqual(silence.modelMs);
		expect(at - d.now).toBeLessThanOrEqual(silence.modelMs);
		expect(silences(fire(d))).toEqual([{ runId, subject: "model" }]);
		expect(d.alarmAt).toBe(at + silence.dormantMs);
		expect(silences(fire(d))).toEqual([]);
		expect(d.alarmAt).toBe(at + 2 * silence.dormantMs);
	});

	it("activity in the reading defers the notice to 2 minutes after it", () => {
		const { d, runId } = silent();
		const at = d.alarmAt ?? assert.fail("no deadline");
		const activity = at - 30_000;
		expect(silences(alarm(d, at, activity))).toEqual([]);
		expect(d.alarmAt).toBe(activity + silence.modelMs);
		expect(silences(alarm(d, activity + silence.modelMs, activity))).toEqual([
			{ runId, subject: "model" },
		]);
	});

	it("a pending question closes the deadline; the answer restarts 2 minutes from it", () => {
		const { d, token, runId } = silent();
		askQuestion(d, token, "q1");
		expect(pending(d)).toBe(true);
		expect(d.alarmAt).toBeUndefined();
		const answeredAt = d.now + 10 * silence.modelMs;
		answer(d, "q1", answeredAt);
		expect(pending(d)).toBe(false);
		expect(d.alarmAt).toBe(answeredAt + silence.modelMs);
		expect(silences(fire(d))).toEqual([{ runId, subject: "model" }]);
	});

	it("a restart keeps the deadline; a fire within tolerance notices, one past it counts afresh", () => {
		const { d, runId } = silent();
		const at = d.alarmAt ?? assert.fail("no deadline");
		d.restart();
		expect(d.alarmAt).toBe(at);
		expect(silences(alarm(d, at + silence.lateMs))).toEqual([
			{ runId, subject: "model" },
		]);

		const late = silent().d;
		const lateAt = late.alarmAt ?? assert.fail("no deadline");
		late.restart();
		const woke = lateAt + silence.lateMs + 1;
		expect(silences(alarm(late, woke))).toEqual([]);
		expect(late.alarmAt).toBe(woke + silence.modelMs);
	});

	it("an open tool holds the model's 2 minutes; 30 minutes without progress is one notice naming it", () => {
		const { d, runId } = silent();
		const start = d.now; // the launch: silence's floor
		const bash = tool("t1", start + 1_000);
		const reading = { lastActivityAt: bash.startedAt, tools: [bash] };
		const due = bash.quietSince + silence.toolMs;
		expect(fireUntil(d, due, () => reading)).toEqual([]); // 9: no notice at 29 minutes
		expect(d.alarmAt).toBe(due);
		expect(silences(alarm(d, due, reading))).toEqual([
			{ runId, subject: "tool", tool: bash },
		]);
		expect(d.alarmAt).toBe(due + silence.dormantMs);
		expect(silences(alarm(d, due + silence.dormantMs, reading))).toEqual([]);
	});

	it("progress restarts a tool's 30 minutes, and a tool that hangs again is noticed again", () => {
		const { d, runId } = silent();
		const start = d.now; // the launch: silence's floor
		const first = tool("t1", start);
		const firstDue = first.startedAt + silence.toolMs;
		expect(
			fireUntil(d, firstDue + 1, () => ({ tools: [first] })).map(
				({ at }) => at,
			),
		).toEqual([firstDue]);
		const resumed = tool("t1", start, firstDue + 5 * 60_000);
		const noticed = fireUntil(
			d,
			resumed.quietSince + 2 * silence.toolMs,
			(at) =>
				at < resumed.quietSince
					? { tools: [first] }
					: { tools: [resumed], lastActivityAt: resumed.quietSince },
		);
		expect(noticed).toEqual([
			{
				at: resumed.quietSince + silence.toolMs,
				silences: [{ runId, subject: "tool", tool: resumed }],
			},
		]);
	});

	it("parallel tools are each noticed on their own; a busy one hides no quiet one", () => {
		const { d, runId } = silent();
		const start = d.now; // the launch: silence's floor
		const quiet = tool("quiet", start);
		const busy = (at: number) =>
			tool("busy", start, at - ((at - start) % (10 * 60_000)));
		const noticed = fireUntil(d, start + 3 * silence.toolMs, (at) => ({
			tools: [quiet, busy(at)],
			lastActivityAt: busy(at).quietSince,
		}));
		expect(noticed).toEqual([
			{
				at: quiet.startedAt + silence.toolMs,
				silences: [{ runId, subject: "tool", tool: quiet }],
			},
		]);
	});

	it("when the last tool closes, the model's 2 minutes count from the latest activity", () => {
		const { d, runId } = silent();
		const start = d.now; // the launch: silence's floor
		const bash = tool("t1", start);
		const closed = start + 10 * 60_000;
		const noticed = fireUntil(d, closed + silence.toolMs, (at) =>
			at < closed
				? { tools: [bash], lastActivityAt: start }
				: { lastActivityAt: closed },
		);
		expect(noticed).toEqual([
			{ at: closed + silence.modelMs, silences: [{ runId, subject: "model" }] },
		]);
	});

	it("a tool started during the dormant cadence is noticed at its due", () => {
		const { d, runId } = silent();
		const start = d.now; // the launch: silence's floor
		expect(silences(fire(d))).toEqual([{ runId, subject: "model" }]);
		const late = tool("t2", start + 10 * 60_000);
		const noticed = fireUntil(d, late.startedAt + 2 * silence.toolMs, (at) =>
			at < late.startedAt
				? { lastActivityAt: start }
				: { tools: [late], lastActivityAt: late.startedAt },
		);
		expect(noticed).toEqual([
			{
				at: late.startedAt + silence.toolMs,
				silences: [{ runId, subject: "tool", tool: late }],
			},
		]);
	});

	it("activity withdraws the outstanding model notice once; with none it writes nothing", () => {
		const { d } = silent();
		const quiet = activity(d);
		expect(withdrawn(quiet)).toEqual([]);
		expect(quiet.events).toEqual([]);
		fire(d);
		d.restart(); // 16
		const [notice, ...more] = withdrawn(activity(d));
		expect(notice).toMatch(/^silence-\d+-0$/);
		expect(more).toEqual([]);
		const again = activity(d);
		expect(withdrawn(again)).toEqual([]);
		expect(again.events).toEqual([]);
	});

	it("a second model notice withdraws the first, and keeps itself outstanding through a re-arm", () => {
		const { d, token } = silent();
		fire(d);
		askQuestion(d, token, "q1");
		answer(d, "q1", d.now + silence.modelMs);
		const second = fire(d);
		const [first] = withdrawn(second);
		expect(first).toMatch(/^silence-\d+-0$/);
		expect(silences(second)).toHaveLength(1);
		// 16: a late fire re-arms and posts nothing, and the second stays outstanding.
		const woke = (d.alarmAt ?? assert.fail("no deadline")) + silence.lateMs + 1;
		expect(silences(alarm(d, woke))).toEqual([]);
		const [last] = withdrawn(activity(d));
		expect(last).toMatch(/^silence-\d+-0$/);
		expect(last).not.toBe(first);
	});

	it("the Run's end keeps its notice, and later activity withdraws nothing", () => {
		const { d, runId } = silent();
		fire(d);
		expect(withdrawn(terminal(d, runId))).toEqual([]);
		expect(withdrawn(activity(d))).toEqual([]);
	});

	it("a tool notice is withdrawn by its own tool's progress or end, never by a parallel tool or other activity", () => {
		const { d } = silent();
		const start = d.now;
		const reading = { tools: [tool("a", start), tool("b", start)] };
		expect(
			fireUntil(d, start + silence.toolMs + 1, () => reading).flatMap(
				({ silences }) => silences,
			),
		).toHaveLength(2);
		// 17: a ping, the model's activity or a parallel tool's start names no noticed tool.
		expect(withdrawn(activity(d))).toEqual([]);
		expect(withdrawn(toolActivity(d, "c", true))).toEqual([]);
		const [b, ...more] = withdrawn(toolActivity(d, "b", false));
		expect(b).toMatch(/^silence-\d+-1$/);
		expect(more).toEqual([]);
		expect(withdrawn(toolActivity(d, "b", true))).toEqual([]);
		expect(withdrawn(toolActivity(d, "a", true))).toEqual([
			b?.replace(/-1$/, "-0"),
		]);
	});

	it("a Task notice is withdrawn by its subagent's progress or its own end, not its own progress", () => {
		const { d } = silent();
		const start = d.now;
		const reading = {
			tools: [
				{ ...tool("t1", start), subagent: "child-1" },
				{ ...tool("t2", start), subagent: "child-2" },
			],
		};
		fireUntil(d, start + silence.toolMs + 1, () => reading);
		// 18: Claude's ping on the Task row, and another subagent's progress.
		expect(withdrawn(toolActivity(d, "t1", false))).toEqual([]);
		expect(withdrawn(subagentActivity(d, "child-3"))).toEqual([]);
		expect(withdrawn(subagentActivity(d, "child-1"))).toEqual([
			expect.stringMatching(/^silence-\d+-0$/),
		]);
		expect(withdrawn(toolActivity(d, "t2", true))).toEqual([
			expect.stringMatching(/^silence-\d+-1$/),
		]);
	});

	it("a log decided without policy.silence has no silence deadline", () => {
		const d = new Driver(provider, "decider");
		running(d);
		expect(d.alarmAt).toBeUndefined();
	});
});

type Act =
	| { readonly kind: "wait"; readonly ms: number }
	| { readonly kind: "activity" }
	| { readonly kind: "alarm"; readonly late: number }
	| { readonly kind: "ask" }
	| { readonly kind: "answer" }
	| { readonly kind: "toolStart" }
	| { readonly kind: "toolProgress"; readonly pick: number }
	| { readonly kind: "toolEnd"; readonly pick: number };
const act: fc.Arbitrary<Act> = fc.oneof(
	fc.record({
		kind: fc.constant("wait" as const),
		ms: fc.integer({ min: 1, max: 2 * silence.dormantMs }),
	}),
	fc.constant({ kind: "activity" as const }),
	fc.record({
		kind: fc.constant("alarm" as const),
		late: fc.oneof(
			fc.constant(0),
			fc.integer({ min: 0, max: 3 * silence.lateMs }),
		),
	}),
	fc.constant({ kind: "ask" as const }),
	fc.constant({ kind: "answer" as const }),
	fc.constant({ kind: "toolStart" as const }),
	fc.record({ kind: fc.constant("toolProgress" as const), pick: fc.nat() }),
	fc.record({ kind: fc.constant("toolEnd" as const), pick: fc.nat() }),
);

describe.each(providers)("%s generated silence traces (D64)", (provider) => {
	it("the decider agrees with the reference, and the reference keeps the rule", () => {
		fc.assert(
			fc.property(fc.array(act, { maxLength: 60 }), (acts) => {
				const ref = new Driver(
					provider,
					"reference",
					undefined,
					true,
					silencePolicy,
				);
				const dec = new Driver(
					provider,
					"decider",
					undefined,
					true,
					silencePolicy,
				);
				const start = ref.now;
				const { token } = running(ref);
				running(dec);
				let now = Math.max(ref.now, dec.now);
				// The newest time silence may count from: a lower bound of the floor, the activity, the answer.
				let quietSince = start;
				let lastActivity: number | undefined;
				// Whether anything restarted the count since the last notice (2).
				let fresh = true;
				let asked = 0;
				// The open tools, each with its own count (9-11); `floor` is a lower bound of silence's floor.
				let tools: {
					toolId: string;
					startedAt: number;
					quietSince: number;
					fresh: boolean;
				}[] = [];
				let started = 0;
				let floor = start;
				// The notices the trace has not yet seen withdrawn, by "model" or tool id (13, 14, 17).
				const shown = new Set<string>();
				const gone = new Set<string>();
				const withdraws = (
					decided: ReturnType<typeof step>,
					expected: number,
				) => {
					const ids = withdrawn(decided);
					expect(ids).toHaveLength(expected);
					for (const id of ids) {
						expect(gone.has(id)).toBe(false);
						gone.add(id);
					}
				};
				const counted = (tool?: { id: string; ended: boolean }) => {
					now++;
					const keys = ["model", ...(tool ? [tool.id] : [])].filter((key) =>
						shown.has(key),
					);
					withdraws(
						both((d) =>
							step(d, { verb: "activity", ...(tool ? { tool } : {}) }, now),
						),
						keys.length,
					); // 19
					for (const key of keys) shown.delete(key);
					lastActivity = now;
					quietSince = Math.max(quietSince, now);
					fresh = true;
				};
				const recount = () => {
					floor = now;
					quietSince = now;
					fresh = true;
					for (const open of tools) open.fresh = true;
				};
				const reading = (): SilenceReading | number | undefined =>
					tools.length === 0
						? lastActivity
						: {
								...(lastActivity === undefined
									? {}
									: { lastActivityAt: lastActivity }),
								tools: tools.map(({ fresh: _, ...open }) => ({
									...open,
									name: "Bash",
								})),
							};
				const both = (run: (d: Driver) => ReturnType<typeof step>) => {
					const expected = run(ref);
					const actual = run(dec);
					expect(silences(actual)).toEqual(silences(expected));
					expect(withdrawn(actual)).toEqual(withdrawn(expected));
					expect(dec.alarmAt).toEqual(ref.alarmAt);
					return expected;
				};
				for (const next of acts) {
					switch (next.kind) {
						case "wait":
							now += next.ms;
							break;
						case "activity":
							counted();
							break;
						case "toolStart":
							started++;
							tools.push({
								toolId: `t${started}`,
								startedAt: now,
								quietSince: now,
								fresh: true,
							});
							counted();
							break;
						case "toolProgress": {
							const open = tools[next.pick % Math.max(tools.length, 1)];
							if (open === undefined) break;
							open.quietSince = now;
							open.fresh = true;
							counted({ id: open.toolId, ended: false });
							break;
						}
						case "toolEnd": {
							const closed = tools[next.pick % Math.max(tools.length, 1)];
							if (closed === undefined) break;
							tools = tools.filter((open) => open !== closed);
							counted({ id: closed.toolId, ended: true });
							break;
						}
						case "ask":
							if (pending(ref)) break;
							asked++;
							now++;
							both((d) =>
								observe(
									d,
									token,
									{
										kind: "interaction_requested",
										interactionId: `q${asked}`,
										interactionKind: "question",
									},
									now,
								),
							);
							break;
						case "answer":
							if (!pending(ref)) break;
							now++;
							both((d) => answer(d, `q${asked}`, now));
							recount();
							break;
						case "alarm": {
							const due = ref.alarmAt;
							if (due === undefined) break;
							now = Math.max(now, due + next.late);
							const waiting = pending(ref);
							const decided = both((d) => alarm(d, now, reading()));
							const noticed = silences(decided);
							expect(ref.alarmAt).toBeGreaterThan(now); // 5
							if (now > due + silence.lateMs) {
								// 4: a late fire posts nothing and counts afresh from now.
								expect(noticed).toEqual([]);
								withdraws(decided, 0); // 16
								recount();
								break;
							}
							if (noticed.length > 0) expect(waiting).toBe(false); // 3
							const keys = noticed.map((notice) =>
								notice.subject === "model" ? "model" : notice.tool.toolId,
							);
							withdraws(decided, keys.filter((key) => shown.has(key)).length); // 14
							for (const key of keys) shown.add(key);
							for (const notice of noticed) {
								if (notice.subject === "model") {
									expect(tools).toEqual([]); // 9
									expect(now - quietSince).toBeGreaterThanOrEqual(
										silence.modelMs,
									); // 1
									expect(fresh).toBe(true); // 2
									expect(ref.alarmAt).toBe(now + silence.dormantMs); // 5
									fresh = false;
									continue;
								}
								const open =
									tools.find(({ toolId }) => toolId === notice.tool.toolId) ??
									assert.fail("a notice for a tool that is not open");
								expect(notice.tool).toEqual({
									toolId: open.toolId,
									name: "Bash",
									startedAt: open.startedAt,
									quietSince: open.quietSince,
								}); // 12
								expect(
									now - Math.max(open.quietSince, floor),
								).toBeGreaterThanOrEqual(silence.toolMs); // 9
								expect(open.fresh).toBe(true); // 2
								open.fresh = false;
							}
							break;
						}
					}
				}
				// 6: a restart refolds to the same deadline.
				const before = ref.alarmAt;
				ref.restart();
				expect(ref.alarmAt).toBe(before);
			}),
			{ seed: 5_064_001, numRuns: 200 },
		);
	});
});
