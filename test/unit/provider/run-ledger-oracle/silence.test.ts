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
 */
import fc from "fast-check";
import { assert, describe, expect, it } from "vitest";
import type {
	DecideContext,
	SendToken,
} from "../../../../src/lib/provider/run-ledger/run-ledger-model.js";
import { policy } from "./harness.js";
import { Driver, fire, observe, running, step } from "./scenarios.js";

const silence = { modelMs: 120_000, dormantMs: 1_800_000, lateMs: 60_000 };
const silencePolicy: DecideContext["policy"] = { ...policy, silence };
const providers = ["claude", "codex", "cursor", "opencode"] as const;

const alarm = (d: Driver, at: number, lastActivityAt?: number) =>
	step(
		d,
		{
			verb: "settle",
			settlement: {
				kind: "alarm_fired",
				...(lastActivityAt === undefined
					? {}
					: { reading: { lastActivityAt } }),
			},
		},
		at,
	);
const silences = (decision: ReturnType<typeof step>) =>
	decision.tag === "Accepted" ? decision.silences : [];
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
	| { readonly kind: "answer" };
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
);

describe.each(providers)("%s generated silence traces (D64)", (provider) => {
	it("the decider agrees with the reference, and the reference keeps the rule", () => {
		fc.assert(
			fc.property(fc.array(act, { maxLength: 40 }), (acts) => {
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
				const both = (run: (d: Driver) => ReturnType<typeof step>) => {
					const expected = run(ref);
					const actual = run(dec);
					expect(silences(actual)).toEqual(silences(expected));
					expect(dec.alarmAt).toEqual(ref.alarmAt);
					return expected;
				};
				for (const next of acts) {
					switch (next.kind) {
						case "wait":
							now += next.ms;
							break;
						case "activity":
							lastActivity = now;
							quietSince = Math.max(quietSince, now);
							fresh = true;
							break;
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
							quietSince = Math.max(quietSince, now);
							fresh = true;
							break;
						case "alarm": {
							const due = ref.alarmAt;
							if (due === undefined) break;
							now = Math.max(now, due + next.late);
							const waiting = pending(ref);
							const decided = both((d) => alarm(d, now, lastActivity));
							const noticed = silences(decided);
							if (now > due + silence.lateMs) {
								// 4: a late fire posts nothing and counts afresh from now.
								expect(noticed).toEqual([]);
								quietSince = now;
								fresh = true;
								break;
							}
							if (noticed.length === 0) break;
							expect(waiting).toBe(false); // 3
							expect(now - quietSince).toBeGreaterThanOrEqual(silence.modelMs); // 1
							expect(fresh).toBe(true); // 2
							expect(ref.alarmAt).toBe(now + silence.dormantMs); // 5
							fresh = false;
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
