// The event-order test (CONTRACT.md 11.3, 32.3): every ordering of up to six events for a Claude
// session with one send and one steer, through the public interface (commitAndSignal, the arm's
// fold, loadLedgerView) on real SQLite. Each ordering is played once, and the file copied after
// every step; a restart is a fresh persistence graph over a copy, which plays the rest. So the six
// places a restart can fall share one setup (conduit-test-10nwj). How it could fail:
// 1. an effect ends twice: it leaves the live view and comes back, or its Run ends twice;
// 2. a live effect names a Run that is not the active one (a running effect with no owner);
// 3. (the inbox is main's module, D58; the ledger view holds none, CONTRACT.md 3610);
// 4. a label's lost work is reported twice (the ledger's reading of a draft restored twice);
// 5. more than 5 transmissions of one input's start;
// 6. the later input starts while the earlier one is still queued;
// 7. a restart's fold differs from a replay of the same events (LI4).
// Gaps, the nearest reading of 11.3's list against today's events (CONTRACT.md 11.3, line 3491):
// the runner wire's reply and hello forms are 32.5's and 32.6's, so a reply is run.released at the
// current or an old transmission and an attemptless run.dispatched, a hello is process_started
// with reattached; receipts are main's outbox writers', which no event here reaches.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import type { CanonicalEvent } from "../../../src/lib/contracts/stored-event.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { loadLedgerView } from "../../../src/lib/persistence/effect/run-ledger-store.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import type { LedgerView } from "../../../src/lib/provider/run-ledger/run-ledger-model.js";
import { makeSessionCreatedEvent } from "../../helpers/persistence-factories.js";

const at = (createdAt: number, metadata = {}) => ({
	createdAt,
	metadata,
	provider: "claude",
});
const hold = (transmission: number) => ({
	runId: "r1",
	runnerId: "rn1",
	commandId: "c1",
	transmission,
});

/** Each step's event at its time. */
const STEPS = {
	claim: (id: string, now: number) =>
		canonicalEvent("run.dispatched", id, hold(1), at(now)),
	retryClaim: (id: string, now: number) =>
		canonicalEvent("run.dispatched", id, hold(2), at(now)),
	attemptless: (id: string, now: number) =>
		canonicalEvent(
			"run.dispatched",
			id,
			{ runId: "r1", runnerId: "rn1" },
			at(now),
		),
	nativeTerminal: (id: string, now: number) =>
		canonicalEvent(
			"turn.completed",
			id,
			{ messageId: "m1" },
			at(now, { runId: "r1" }),
		),
	replyCurrent: (id: string, now: number) =>
		canonicalEvent(
			"run.released",
			id,
			{ ...hold(1), reason: "NotSent" },
			at(now),
		),
	replyOld: (id: string, now: number) =>
		canonicalEvent(
			"run.released",
			id,
			{ ...hold(0), reason: "NotSent" },
			at(now),
		),
	refusal: (id: string, now: number) =>
		canonicalEvent(
			"run.released",
			id,
			{ ...hold(1), reason: "Refused" },
			at(now),
		),
	resumeRejected: (id: string, now: number) =>
		canonicalEvent(
			"run.released",
			id,
			{ ...hold(1), reason: "ResumeRejected" },
			at(now),
		),
	hello: (id: string, now: number) =>
		canonicalEvent(
			"evidence.process_started",
			id,
			{ runnerId: "rn1", label: "rn1", reattached: true },
			at(now),
		),
	runnerLost: (id: string, now: number) =>
		canonicalEvent(
			"evidence.process_lost",
			id,
			{ runnerId: "rn1", retiredAt: now },
			at(now),
		),
	stop: (id: string, now: number) =>
		canonicalEvent(
			"interrupt.requested",
			id,
			{
				providerProcessId: "p1",
				stop: {
					deadlineAt: now + 500,
					owners: [{ runId: "r1" }],
					turnIds: [],
					runnerBacked: true,
					retainedSteers: false,
				},
			},
			at(now, { commandId: "cs" }),
		),
	alarm: (id: string, now: number) =>
		canonicalEvent("evidence.alarm_fired", id, { alarmAt: now }, at(now)),
} as const;
type Step = keyof typeof STEPS;

/** Five events each; every permutation, with the restart at each of the six places in it. */
const GROUPS: readonly (readonly Step[])[] = [
	["claim", "replyOld", "nativeTerminal", "refusal", "runnerLost"],
	["claim", "stop", "hello", "resumeRejected", "alarm"],
	["claim", "retryClaim", "attemptless", "replyCurrent", "nativeTerminal"],
];
const EVENTS = 5;

const permutations = <A>(items: readonly A[]): A[][] =>
	items.length === 0
		? [[]]
		: items.flatMap((item, index) =>
				permutations(items.filter((_, other) => other !== index)).map(
					(rest) => [item, ...rest],
				),
			);

/** One send and one steer, handed off; the send's Run requested. */
const prefix = (id: string) => [
	makeSessionCreatedEvent(id, { provider: "claude", createdAt: 1000 }),
	canonicalEvent(
		"input.admitted",
		id,
		{
			sessionId: id,
			inputId: "u1",
			delivery: "queue",
			request: { text: "a", images: [] },
		},
		at(1001),
	),
	canonicalEvent("input.sent", id, { sessionId: id, inputId: "u1" }, at(1002)),
	canonicalEvent(
		"run.requested",
		id,
		{ runId: "r1", inputId: "u1" },
		at(1003, { runId: "r1" }),
	),
	canonicalEvent(
		"input.admitted",
		id,
		{
			sessionId: id,
			inputId: "u2",
			delivery: "steer",
			request: { text: "b", images: [] },
		},
		at(1004),
	),
	canonicalEvent(
		"input.sent",
		id,
		{ sessionId: id, inputId: "u2", steer: true },
		at(1005),
	),
];

/** Every ordering's batches: the prefix, then one event a step. */
const orderings = GROUPS.flatMap((group, groupIndex) =>
	permutations(group).map((steps, index) => {
		const id = `g${groupIndex}-${index}`;
		const batches: CanonicalEvent[][] = [
			prefix(id),
			...steps.map((step, position) => [
				STEPS[step](id, 2000 + 1000 * position),
			]),
		];
		return { id, steps, batches };
	}),
);

const entries = Effect.flatMap(
	SqlClient.SqlClient,
	(sql) =>
		sql<{
			session_id: string;
			changes_json: string;
		}>`SELECT session_id, changes_json FROM run_ledger_entries ORDER BY session_id, entry_seq`,
);

/**
 * One graph over the file: commits every ordering's batches from the given one, a step at a time,
 * reading each session's view after its step. The sessions share a step's commit; each folds alone.
 */
const play = (file: string, from: number, copyTo?: (step: number) => string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const commit = yield* makeCommitAndSignal;
		const views = new Map<string, LedgerView[]>();
		for (let step = from; step <= EVENTS; step++) {
			yield* commit(orderings.flatMap(({ batches }) => batches[step] ?? []));
			for (const { id } of orderings) {
				const view = yield* loadLedgerView(id);
				if (view) views.set(id, [...(views.get(id) ?? []), view]);
			}
			if (copyTo) yield* sql`VACUUM INTO ${copyTo(step)}`;
		}
		return { views, entries: yield* entries };
	}).pipe(Effect.provide(makePersistenceEffectLayer(file, "test-project")));

/** How often each session's Run ended: the decisions that set, or changed, its record's ended (LEDGER_ENDS_SQL). */
const runEnds = (log: Effect.Success<typeof entries>) => {
	const ends = new Map<string, number>();
	const ended = new Map<string, string | undefined>();
	for (const entry of log)
		for (const change of JSON.parse(entry.changes_json) as {
			kind: string;
			value: { runId: string; ended?: unknown } | null;
		}[]) {
			if (change.kind !== "run" || change.value === null) continue;
			const run = `${entry.session_id}\u0000${change.value.runId}`;
			const was = ended.get(run);
			const now = JSON.stringify(change.value.ended);
			ended.set(run, now);
			if (now === undefined || now === was) continue;
			ends.set(entry.session_id, (ends.get(entry.session_id) ?? 0) + 1);
		}
	return ends;
};

/** The first view that breaks an invariant (index 0 is the prefix's), with its reason. */
const firstViolation = (trace: readonly LedgerView[], runEnds: number) => {
	const ended = new Set<string>();
	const lost = new Set<string>();
	const starts = new Map<string, Set<string>>();
	let live = new Set<string>();
	let lostNow = new Set<string>();
	for (const [step, view] of trace.entries()) {
		const fail = (reason: string) => ({ step, reason });
		const issues = new Set(
			view.live.map((issue) =>
				issue.tag === "Main"
					? `${issue.commandId}:${issue.effect.kind}`
					: issue.token,
			),
		);
		// An unlaunch (3.6) returns its Run to Queued: its issue left live with no terminal, and a
		// relaunch transmits it again (D50).
		if (view.active?.tag !== "Queued")
			for (const key of live) if (!issues.has(key)) ended.add(key);
		for (const key of issues)
			if (ended.has(key)) return fail(`1: ${key} ended and came back`);
		live = issues;
		for (const issue of view.live) {
			if (
				"runId" in issue.effect &&
				issue.effect.runId !== null &&
				issue.effect.runId !== view.active?.runId
			)
				return fail(`2: ${issue.effect.kind} names no active Run`);
			if (issue.tag === "Main" && issue.effect.kind === "start") {
				const commands = starts.get(issue.effect.inputId) ?? new Set();
				starts.set(issue.effect.inputId, commands.add(issue.commandId));
				if (commands.size > 5) return fail("5: more than 5 transmissions");
			}
		}
		const inputs = view.active?.inputs ?? [];
		const state = (inputId: string) =>
			inputs.find((input) => input.inputId === inputId)?.state.tag;
		if (
			state("u2") !== undefined &&
			state("u2") !== "Queued" &&
			state("u1") === "Queued"
		)
			return fail("6: u2 started while u1 queued");
		const labels = view.lostWork.map((work) => work.label);
		const nextLost = new Set(labels);
		if (
			nextLost.size < labels.length ||
			labels.some((label) => !lostNow.has(label) && lost.has(label))
		)
			return fail("4: lost work reported twice");
		for (const label of labels) lost.add(label);
		lostNow = nextLost;
	}
	return runEnds > 1
		? { step: trace.length - 1, reason: "1: the Run ended twice" }
		: undefined;
};

describe("Run Ledger event order (11.3)", () => {
	it.effect(
		"holds every invariant over every ordering of up to six events, across a restart",
		() =>
			Effect.acquireUseRelease(
				Effect.sync(() => mkdtempSync(join(tmpdir(), "run-ledger-order-"))),
				(dir) =>
					Effect.gen(function* () {
						const copy = (step: number) => join(dir, `after-${step}.db`);
						const unbroken = yield* play(join(dir, "events.db"), 0, copy);
						// 7: the same events appended and replayed from scratch on a second file.
						const replayed = yield* Effect.gen(function* () {
							const store = yield* EventStoreEffectTag;
							for (const { batches } of orderings)
								yield* store.appendBatch(batches.flat());
							yield* (yield* ProjectionRunnerEffectTag).recover();
							return yield* entries;
						}).pipe(
							Effect.provide(
								makePersistenceEffectLayer(
									join(dir, "replay.db"),
									"test-project",
								),
							),
						);
						const restarts = yield* Effect.forEach(
							Array.from({ length: EVENTS + 1 }, (_, step) => step),
							(step) =>
								Effect.map(play(copy(step), step + 1), (rest) => {
									const ends = runEnds(rest.entries);
									const violations = orderings.flatMap(({ id, steps }) => {
										const found = firstViolation(
											[
												...(unbroken.views.get(id) ?? []).slice(0, step + 1),
												...(rest.views.get(id) ?? []),
											],
											ends.get(id) ?? 0,
										);
										// View n follows the n-th event.
										return found
											? [
													{
														steps: steps.slice(0, found.step),
														restartAfter: step,
														reason: found.reason,
													},
												]
											: [];
									});
									return { step, entries: rest.entries, ends, violations };
								}),
						);
						const violations = restarts.flatMap(
							(restart) => restart.violations,
						);
						const differing = restarts
							.filter(
								(restart) =>
									JSON.stringify(restart.entries) !== JSON.stringify(replayed),
							)
							.map((restart) => restart.step);
						// Beside the test, ignored by git; Playwright wipes test-results/.
						const artifacts = join(import.meta.dirname, "artifacts");
						mkdirSync(artifacts, { recursive: true });
						writeFileSync(
							join(artifacts, "run-ledger-event-order.json"),
							`${JSON.stringify(
								{
									orderings: orderings.length * restarts.length,
									groups: GROUPS,
									entries: restarts.reduce(
										(n, { entries }) => n + entries.length,
										0,
									),
									runEnds: restarts
										.flatMap(({ ends }) => [...ends.values()])
										.reduce((a, b) => a + b, 0),
									violations: violations.length,
									smallest:
										[...violations].sort(
											(a, b) => a.steps.length - b.steps.length,
										)[0] ?? null,
									replayMatches: differing.length === 0,
								},
								null,
								"\t",
							)}\n`,
						);
						return { violations, restarts, replayed };
					}),
				(dir) =>
					Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
			).pipe(
				Effect.tap(({ violations, restarts, replayed }) =>
					Effect.sync(() => {
						expect(violations.slice(0, 3)).toEqual([]);
						for (const { entries, ends } of restarts) {
							expect(entries).toEqual(replayed);
							// The orderings reach the Run's end, so 1's end count is exercised.
							expect(ends.size).toBeGreaterThan(orderings.length / 2);
						}
					}),
				),
			),
		180_000,
	);
});
