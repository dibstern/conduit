import fc from "fast-check";
import { assert, describe, expect, it } from "vitest";
import type {
	RootMessage,
	RootTaskRun,
} from "../../../src/lib/contracts/root-tasks.js";
import type {
	LedgerView,
	TaskKey,
} from "../../../src/lib/provider/run-ledger/run-ledger-model.js";
import {
	activeRuns,
	applyRootMessage,
	type HeldRoot,
	runKey,
	runsOf,
	turnRows,
	turnTaskRows,
} from "../../../src/lib/root-tasks.js";
import {
	deriveRootMessage,
	ledgerFacts,
	type RootFacts,
} from "../../../src/lib/session/session-activity-view.js";
import { rootTaskRun as run } from "../../helpers/root-task-run.js";
import {
	runTrace,
	traceArb,
} from "../provider/run-ledger-oracle/task-run-traces.js";

/**
 * hyx7k.5: a browser holds only what root messages said, applied by the one shared module. What can
 * go wrong: an older message moves a status or an open run, a missed end leaves a run open, a run
 * learns its agent late and nobody is told, a resumed run takes its first run's row, a nested run
 * is missing from its root, and a paused or ambient run counts as work.
 */

const root = "root";
/** A run no tool call launched. */
const uncalled = ({ toolCallId: _, ...rest }: RootTaskRun): RootTaskRun => rest;
const ended = (
	taskId: string,
	runId: string,
	more: Partial<RootTaskRun> = {},
) => run(taskId, runId, { state: "ended", outcome: "completed", ...more });
const message = (
	version: number,
	more: Partial<Omit<RootMessage, "version">> = {},
): RootMessage => ({
	rootId: root,
	version,
	open: [],
	ended: [],
	statuses: { [root]: "idle" },
	...more,
});
const held = (...messages: RootMessage[]): HeldRoot => {
	const last = messages.reduce<HeldRoot | undefined>(
		applyRootMessage,
		undefined,
	);
	assert(last);
	return last;
};
const turn = (calls: readonly string[], from = 0, until = 0) => ({
	calls: new Set(calls),
	from,
	until,
});
const ids = (runs: readonly RootTaskRun[]) => runs.map(({ key }) => key.runId);
/** Each row a turn shows, as its run id and those of the runs listed under it. */
const rows = (
	root1: HeldRoot,
	sessionId: string,
	span: ReturnType<typeof turn>,
) =>
	turnRows(runsOf(root1, sessionId), span).map(({ run, nested }) =>
		[run.key.runId, ...ids(nested)].join(">"),
	);

describe("[hyx7k.5] a browser applies root messages by the shared module", () => {
	it("replaces statuses and open runs in whole, and drops an open run the message lacks", () => {
		const root1 = held(
			message(1, {
				open: [run("a", "r1"), run("b", "r2")],
				statuses: { [root]: "working", child: "working" },
			}),
			message(2, { open: [run("b", "r2", { paused: true })] }),
		);
		expect(ids(runsOf(root1, root))).toEqual(["r2"]);
		expect(runsOf(root1, root)[0]?.paused).toBe(true);
		expect(root1.statuses).toEqual({ [root]: "idle" });
	});

	it("keeps an ended run the next message does not carry", () => {
		const root1 = held(
			message(1, { ended: [ended("a", "r1")] }),
			message(2, { open: [run("b", "r2")] }),
		);
		expect(ids(runsOf(root1, root))).toEqual(["r1", "r2"]);
	});

	it("an older message changes no status and no open run, and its ended runs still apply", () => {
		const now = message(5, {
			open: [run("b", "r2")],
			statuses: { [root]: "working" },
		});
		const late = message(4, {
			open: [run("b", "r2", { paused: true }), run("c", "r3")],
			ended: [ended("a", "r1")],
			statuses: { [root]: "paused" },
		});
		const root1 = held(now, late);
		expect(root1.version).toBe(5);
		expect(root1.statuses).toEqual({ [root]: "working" });
		expect(ids(activeRuns(runsOf(root1, root)))).toEqual(["r2"]);
		expect(ids(runsOf(root1, root))).toEqual(["r1", "r2"]);
	});

	it("a message for another root replaces what was held", () => {
		const other = held(
			message(9, { open: [run("a", "r1")], ended: [ended("b", "r2")] }),
			message(3, { rootId: "other", open: [run("c", "r3")] }),
		);
		expect(other.version).toBe(3);
		expect(ids(runsOf(other, "other"))).toEqual(["r3"]);
	});

	it("shows runs in the order they opened, whichever message brought them", () => {
		const root1 = held(
			message(1, { open: [run("b", "r2", { openedAt: 20 })] }),
			message(2, {
				open: [run("b", "r2", { openedAt: 20 })],
				ended: [ended("a", "r1", { openedAt: 10 })],
			}),
		);
		expect(ids(runsOf(root1, root))).toEqual(["r1", "r2"]);
	});
});

describe("[hyx7k.5] narrowing a root's runs", () => {
	const agent = { childSessionId: "agent" };
	const all = held(
		message(1, {
			ended: [
				// Resumed twice: three runs of one task, one Child Session, three launching calls.
				ended("a", "r1", { ...agent, openedAt: 1 }),
				ended("a", "r2", { ...agent, openedAt: 2 }),
			],
			open: [
				run("a", "r3", { ...agent, openedAt: 3 }),
				run("n", "r4", {
					openedAt: 4,
					parent: { taskId: "a", runId: "r1" },
					toolCallId: "inside",
				}),
				uncalled(
					run("m", "r5", { openedAt: 5, parent: { taskId: "n", runId: "r4" } }),
				),
				uncalled(run("w", "r6", { openedAt: 6 })),
			],
		}),
	);

	it("a root shows every run in it, nested ones too", () => {
		expect(ids(runsOf(all, root))).toEqual([
			"r1",
			"r2",
			"r3",
			"r4",
			"r5",
			"r6",
		]);
	});

	it("each run belongs to the turn whose tool call launched it", () => {
		expect(rows(all, root, turn(["call-r2"]))).toEqual(["r2"]);
		expect(rows(all, root, turn(["call-r3"]))).toEqual(["r3"]);
	});

	it("an open run lists the open runs beneath it, and one whose parent ended has a row of its own", () => {
		expect(rows(all, root, turn(["call-r1"]))).toEqual(["r1", "r4>r5"]);
		const under = { parent: { taskId: "a", runId: "r1" } };
		const live = held(
			message(1, {
				open: [
					run("a", "r1", { openedAt: 1 }),
					run("b", "r2", { ...under, openedAt: 2 }),
					run("c", "r3", { ...under, openedAt: 3, paused: true }),
					run("d", "r4", { ...under, openedAt: 4, ambient: true }),
				],
				ended: [ended("e", "r5", { ...under, openedAt: 5 })],
			}),
		);
		expect(rows(live, root, turn(["call-r1"]))).toEqual(["r1>r2>r3"]);
	});

	it("a run opened in one millisecond with its parent is listed under it alone, whichever id sorts first", () => {
		const tied = held(
			message(1, {
				ended: [ended("a", "r1")],
				open: [
					run("b", "r3", { parent: { taskId: "a", runId: "r1" } }),
					run("c", "r2", { parent: { taskId: "b", runId: "r3" } }),
				],
			}),
		);
		expect(rows(tied, root, turn(["call-r1"]))).toEqual(["r1", "r3>r2"]);
	});

	it("a child session shows only the runs nested under its Task Runs", () => {
		expect(ids(runsOf(all, "agent"))).toEqual(["r4", "r5"]);
		expect(rows(all, "agent", turn(["inside"]))).toEqual(["r4>r5"]);
		expect(runsOf(all, "stranger")).toEqual([]);
	});

	it("a parent named without a run id is its task's latest run opened before the child", () => {
		const loose = held(
			message(1, {
				ended: [ended("a", "r1", { openedAt: 1 })],
				open: [
					run("n", "r2", { openedAt: 2, parent: { taskId: "a" } }),
					run("a", "r3", { openedAt: 3 }),
				],
			}),
		);
		expect(rows(loose, root, turn(["call-r1"]))).toEqual(["r1", "r2"]);
		expect(rows(loose, root, turn(["call-r3"]))).toEqual(["r3"]);
	});

	it("a run with no launching call shows in the turn it opened in, and nowhere else", () => {
		expect(rows(all, root, turn([], 6, 7))).toEqual(["r6"]);
		expect(rows(all, root, turn([], 6))).toEqual([]);
		expect(rows(all, root, turn(["call-r3"], 3, 6))).toEqual(["r3"]);
		// An agent's own run with no call shows in its session's turn.
		const inside = held(
			message(1, {
				open: [
					run("a", "r1", { ...agent, openedAt: 1 }),
					uncalled(
						run("n", "r2", {
							openedAt: 2,
							parent: { taskId: "a", runId: "r1" },
						}),
					),
				],
			}),
		);
		expect(rows(inside, "agent", turn([], 2, 3))).toEqual(["r2"]);
	});

	it("active runs are open, neither paused nor ambient", () => {
		const root1 = held(
			message(1, {
				ended: [ended("a", "r1")],
				open: [
					run("b", "r2", { paused: true }),
					run("c", "r3", { ambient: true }),
					run("d", "r4", { checking: true }),
				],
			}),
		);
		expect(ids(activeRuns(runsOf(root1, root)))).toEqual(["r4"]);
	});
});

describe("[hyx7k.5] the task rows of a turn", () => {
	const shell = { taskType: "local_bash", kind: "shell" };
	const waited = { backgrounded: false };
	const every = { calls: new Set<string>(), from: 0, until: 100 };
	const tasks = (...runs: RootTaskRun[]) => {
		const lists = turnTaskRows(runs, {
			...every,
			calls: new Set(runs.flatMap(({ toolCallId }) => toolCallId ?? [])),
		});
		return {
			open: ids(lists.open.map(({ run }) => run)),
			finished: ids(lists.finished.map(({ run }) => run)),
			launches: ids(lists.launches.map(({ run }) => run)),
			uncalled: ids(lists.uncalled.map(({ run }) => run)),
			nested: lists.launches.flatMap(({ nested }) => ids(nested)),
			states: lists.launches.map(({ state }) => state),
		};
	};

	it("an agent is a task in the foreground too, and a shell its agent waits on is not", () => {
		expect(
			tasks(
				run("a", "r1", waited),
				run("b", "r2", { ...shell, ...waited }),
				run("c", "r3", shell),
				ended("d", "r4", waited),
			),
		).toMatchObject({
			open: ["r1", "r3"],
			finished: ["r4"],
			launches: ["r1", "r3", "r4"],
		});
	});

	it("an ambient run shows on the call that launched it and in no list", () => {
		expect(tasks(run("a", "r1", { ambient: true }))).toMatchObject({
			open: [],
			launches: ["r1"],
		});
	});

	it("only a backgrounded run no call launched needs a row of its own", () => {
		expect(
			tasks(
				uncalled(run("main", "r1")),
				uncalled(run("a", "r2", waited)),
				uncalled(run("b", "r3", { ambient: true })),
				run("c", "r4"),
			).uncalled,
		).toEqual(["r1"]);
	});

	it("a shell a nested agent waits on is not listed under the agent above", () => {
		const parent = { parent: { taskId: "a", runId: "r1" } };
		expect(
			tasks(
				run("a", "r1"),
				uncalled(run("b", "r2", { ...parent, ...shell, ...waited })),
				uncalled(run("c", "r3", { ...parent, ...waited })),
			).nested,
		).toEqual(["r3"]);
	});

	it.each([
		["an ambient run", { ambient: true }],
		["a shell its agent waits on", { ...shell, ...waited }],
	] as const)("a task beneath %s, which no list shows, has a row of its own", (_, above) => {
		const under = (taskId: string, runId: string) => ({
			parent: { taskId, runId },
		});
		const lists = turnTaskRows(
			[
				run("a", "r1", above),
				uncalled(run("b", "r2", under("a", "r1"))),
				uncalled(run("c", "r3", under("b", "r2"))),
			],
			{ ...every, calls: new Set(["call-r1"]) },
		);
		expect(
			lists.open.map(({ run, nested }) => [ids([run]), ids(nested)]),
		).toEqual([[["r2"], ["r3"]]]);
	});

	it.each([
		[{}, { kind: "running" }],
		[waited, { kind: "running" }],
		[{ checking: true }, { kind: "running" }],
		[{ paused: true }, { kind: "paused" }],
		[
			{ state: "ended", outcome: "completed" },
			{ kind: "finished", outcome: "completed" },
		],
		[
			{ state: "ended", outcome: "failed", ...waited },
			{ kind: "finished", outcome: "failed" },
		],
		[
			{ state: "ended", outcome: "stopped", paused: true },
			{ kind: "finished", outcome: "interrupted" },
		],
		[
			{ state: "ended", outcome: "lost", reason: "off list" },
			{ kind: "finished", outcome: "interrupted", reason: "off list" },
		],
		[
			{ state: "ended", outcome: "lost" },
			{ kind: "finished", outcome: "interrupted", reason: "lost" },
		],
	] satisfies [
		Partial<RootTaskRun>,
		object,
	][])("a run that is %o shows %o", (more, state) => {
		expect(tasks(run("a", "r1", more)).states).toEqual([state]);
	});
});

const facts = (more: Partial<RootFacts> = {}): RootFacts => ({
	rootId: root,
	version: 1,
	runs: [],
	servers: [],
	children: [],
	...more,
});
const ledgerRun = (
	taskId: string,
	more: Partial<RootFacts["runs"][number]> = {},
): RootFacts["runs"][number] => {
	const { class: _, ...view } = run(taskId, "r1");
	return { ...view, version: 1, ...more };
};
const statusesOf = (more: Partial<RootFacts>) =>
	deriveRootMessage(facts(more)).statuses;

describe("[hyx7k.5] the status of every session row in a root", () => {
	it("only paused runs read paused, only ambient ones read idle", () => {
		expect(statusesOf({ runs: [ledgerRun("a", { paused: true })] })).toEqual({
			[root]: "paused",
		});
		expect(statusesOf({ runs: [ledgerRun("a", { ambient: true })] })).toEqual({
			[root]: "idle",
		});
		expect(
			statusesOf({ runs: [ledgerRun("a", { ambient: true, paused: true })] }),
		).toEqual({ [root]: "idle" });
	});

	it("work beats a watcher, and a watcher beats a pause", () => {
		const paused = ledgerRun("p", { paused: true });
		const monitor = ledgerRun("m", { kind: "monitor" });
		expect(statusesOf({ runs: [paused, monitor] })).toEqual({
			[root]: "background",
		});
		expect(statusesOf({ runs: [paused, monitor, ledgerRun("a")] })).toEqual({
			[root]: "working",
		});
	});

	it("a child session of a paused run reads paused, though its own turn is open", () => {
		const children = [
			{ id: "one", running: true },
			{ id: "two", running: true },
		];
		expect(
			statusesOf({
				children,
				runs: [
					ledgerRun("a", { childSessionId: "one", paused: true }),
					ledgerRun("b", { childSessionId: "two" }),
				],
			}),
		).toEqual({ [root]: "working", one: "paused", two: "working" });
	});

	it("work nested under a paused run still reads working on the child and the root", () => {
		expect(
			statusesOf({
				children: [{ id: "one", running: true }],
				runs: [
					ledgerRun("a", { childSessionId: "one", paused: true }),
					ledgerRun("n", { parent: { taskId: "a", runId: "r1" } }),
				],
			}),
		).toEqual({ [root]: "working", one: "working" });
	});

	it("a resumed agent's earlier pause says nothing about its open run", () => {
		expect(
			statusesOf({
				children: [{ id: "one", running: true }],
				runs: [
					ledgerRun("a", {
						childSessionId: "one",
						state: "ended",
						outcome: "stopped",
						paused: true,
					}),
					ledgerRun("a", {
						key: { taskId: "a", runId: "r2" },
						childSessionId: "one",
					}),
				],
			}),
		).toEqual({ [root]: "working", one: "working" });
	});

	it("one run changing beside 200 ended ones sends the open runs and that run", () => {
		const done = Array.from({ length: 200 }, (_, i) =>
			ledgerRun(`done-${i}`, {
				state: "ended",
				outcome: "completed",
				version: 3,
			}),
		);
		const next = facts({
			version: 9,
			runs: [
				...done,
				ledgerRun("open", { version: 2 }),
				ledgerRun("just", { state: "ended", outcome: "failed", version: 9 }),
			],
		});
		const sent = deriveRootMessage(next, 8);
		expect(sent.open.map(({ key }) => key.taskId)).toEqual(["open"]);
		expect(sent.ended.map(({ key }) => key.taskId)).toEqual(["just"]);
		expect(deriveRootMessage(next).ended).toHaveLength(201);
	});

	it("a message reads each of 1,000 nested runs a few times, not once per child session", () => {
		let reads = 0;
		const runs = Array.from({ length: 1000 }, (_, i) => {
			const { key, ...rest } = ledgerRun(`t${i}`, {
				childSessionId: `c${i}`,
				...(i === 0
					? {}
					: {
							parent: { taskId: `t${Math.floor((i - 1) / 10)}`, runId: "r1" },
						}),
			});
			return {
				...rest,
				get key() {
					reads += 1;
					return key;
				},
			};
		});
		const { statuses } = deriveRootMessage(
			facts({
				runs,
				children: runs.map((_, i) => ({ id: `c${i}`, running: true })),
			}),
		);
		expect(Object.keys(statuses)).toHaveLength(1001);
		expect(reads).toBeLessThan(20 * runs.length);
	});
});

// ---------------------------------------------------------------------------------------------
// The ledger's own generator (task-run-traces.ts) drives the ledger; its view is served as root
// messages to two browsers, which disconnect, reopen and hear old messages again.

type Link = "a" | "b";
interface Delivery {
	/** Each browser: hears this message, misses it with its connection, or opens the root again. */
	readonly browsers: readonly ("hears" | "drops" | "reopens")[];
	/** The task whose agent's session becomes known at this step. */
	readonly learns?: Link | undefined;
	/** An earlier message's open runs and statuses arrive again, as another stream may send them. */
	readonly stale?: number | undefined;
}
const deliveryArb: fc.Arbitrary<Delivery> = fc.record({
	browsers: fc.tuple(
		fc.constantFrom("hears", "hears", "hears", "drops", "reopens"),
		fc.constantFrom("hears", "drops", "reopens"),
	),
	learns: fc.option(fc.constantFrom<Link>("a", "b"), {
		nil: undefined,
		freq: 4,
	}),
	stale: fc.option(fc.nat(6), { nil: undefined, freq: 4 }),
});

/** Whether the main thread launched `run`: the first opened, of runs that name each other as parent (E7). */
function isTop(
	ledger: NonNullable<LedgerView["taskRuns"]>,
	run: (typeof ledger)[number],
): boolean {
	const above = new Set([run]);
	for (const { parent } of above) {
		const next =
			parent && ledger.find(({ key }) => runKey(key) === runKey(parent));
		if (next) above.add(next);
		if (next === run) return ledger.find((each) => above.has(each)) === run;
	}
	return above.size === 1;
}

/** F1, F11, F13 and F14 on one held root, stated from the ledger's view alone. */
function checkHeld(
	browser: HeldRoot,
	view: LedgerView,
	childOf: ReadonlyMap<string, string>,
) {
	const ledger = view.taskRuns ?? [];
	const shown = runsOf(browser, root);
	const facts = (runs: readonly { readonly key: TaskKey }[]) =>
		new Map(runs.map((each) => [runKey(each.key), each]));
	const byKey = facts(shown);
	assert.equal(
		shown.length,
		ledger.length,
		"F14: a run is missing or invented",
	);
	for (const want of ledger) {
		const { cwd: _, ...fields } = want;
		const got = byKey.get(runKey(want.key));
		assert(got, `F14: ${runKey(want.key)} is missing`);
		// F1, F13: what every surface shows is the ledger's own state and description.
		expect(got).toMatchObject(fields);
		expect(got).toMatchObject(
			childOf.has(want.key.taskId)
				? { childSessionId: childOf.get(want.key.taskId) }
				: {},
		);
	}
	// F13: a launch row finds its own run by the tool call, whatever its task ran before.
	for (const want of ledger)
		if (want.toolCallId !== undefined)
			assert(
				turnRows(shown, turn([want.toolCallId])).some(
					({ run }) => runKey(run.key) === runKey(want.key),
				),
				"F13: a launching call does not find its run",
			);
	const open = ledger.filter(({ state }) => state === "open");
	// F14: the turn that made the root's own calls shows every open run once, nested or not.
	const own = ledger.flatMap((run) =>
		run.toolCallId !== undefined && isTop(ledger, run) ? [run.toolCallId] : [],
	);
	assert.deepEqual(
		turnRows(
			shown,
			turn(own, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY),
		)
			.flatMap(({ run, nested }) => [run, ...nested])
			.filter(({ state, ambient }) => state !== "ended" && !ambient)
			.map(({ key }) => runKey(key))
			.sort(),
		open
			.filter(({ ambient }) => !ambient)
			.map(({ key }) => runKey(key))
			.sort(),
		"F14: a turn misses an open run or shows it twice",
	);
	// F13: that turn's tasks are its agents and backgrounded runs, open or finished as the ledger has them.
	const tasks = turnTaskRows(
		shown,
		turn(own, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY),
	);
	const isTask = (run: (typeof ledger)[number]) =>
		!run.ambient && (run.backgrounded || run.kind === "subagent");
	assert.deepEqual(
		tasks.open
			.flatMap(({ run, nested }) => [run, ...nested])
			.map(({ key }) => runKey(key))
			.sort(),
		open
			.filter(isTask)
			.map(({ key }) => runKey(key))
			.sort(),
		"F13: the open tasks listed are not the ledger's",
	);
	assert.deepEqual(
		tasks.finished.flatMap(({ run }) =>
			run.toolCallId === undefined ? [] : [runKey(run.key)],
		),
		runsOf(browser, root).flatMap(({ key }) => {
			const run = ledger.find((each) => runKey(each.key) === runKey(key));
			return run?.state === "ended" &&
				isTask(run) &&
				own.includes(run.toolCallId ?? "")
				? [runKey(key)]
				: [];
		}),
		"F13: the finished tasks listed are not the ledger's",
	);
	const counted = open.filter(({ paused, ambient }) => !paused && !ambient);
	assert.equal(
		activeRuns(shown).length,
		counted.length,
		"the count holds a paused or ambient run, or misses one",
	);
	const status = browser.statuses[root];
	const unknown = view.tasks.tag === "unknown";
	if (view.active || counted.some(({ kind }) => kind !== "monitor"))
		assert.equal(
			status,
			"working",
			"F11: a session with open work is not working",
		);
	else if (unknown || counted.some(({ backgrounded }) => backgrounded))
		assert.equal(
			status,
			"background",
			"F11: a watched session is not background",
		);
	else if (open.some(({ paused, ambient }) => paused && !ambient))
		assert.equal(status, "paused", "F11: only paused runs read paused");
	else if (counted.length === 0)
		assert.equal(status, "idle", "F11: nothing or only ambient runs read idle");
	for (const [taskId, child] of childOf) {
		const own = open.filter(({ key }) => key.taskId === taskId);
		if (
			own.length > 0 &&
			open.length === own.length &&
			own.every((r) => r.paused)
		)
			assert.equal(
				browser.statuses[child],
				"paused",
				"a paused agent's session",
			);
	}
}

describe.each([
	"claude",
	"codex",
] as const)("[hyx7k.5] %s root messages over generated evidence", (provider) => {
	it("a browser's runs and statuses equal the ledger's after any messages, disconnects and reopened roots (F1, F11, F13, F14)", () => {
		fc.assert(
			fc.property(
				traceArb,
				fc.array(deliveryArb, { minLength: 1, maxLength: 12 }),
				(actions, deliveries) => {
					let version = 0;
					let step = 0;
					const versions = new Map<string, number>();
					const last = new Map<string, string>();
					const childOf = new Map<string, string>();
					const sent: RootMessage[] = [];
					const browsers: { held?: HeldRoot; at?: number }[] = [{}, {}];
					runTrace(provider, actions, (view) => {
						const delivery = deliveries[step++ % deliveries.length];
						assert(delivery);
						version += 1;
						if (delivery.learns)
							childOf.set(delivery.learns, `child-${delivery.learns}`);
						const known = ledgerFacts(
							view,
							new Map(
								(view.taskRuns ?? []).flatMap(({ key }) => {
									const childSessionId = childOf.get(key.taskId);
									return childSessionId
										? [[runKey(key), { childSessionId }]]
										: [];
								}),
							),
						);
						const runs = known.runs.map((each) => {
							const id = runKey(each.key);
							const now = JSON.stringify(each);
							// The store's rule: a write that changes the run stamps it.
							if (last.get(id) !== now) versions.set(id, version);
							last.set(id, now);
							return { ...each, version: versions.get(id) ?? version };
						});
						const facts: RootFacts = {
							...known,
							rootId: root,
							version,
							runs,
							children: [...childOf.values()].map((id) => ({
								id,
								running: runs.some(
									(each) => each.childSessionId === id && each.state === "open",
								),
							})),
						};
						sent.push({ ...deriveRootMessage(facts), ended: [] });
						browsers.forEach((browser, index) => {
							const how = delivery.browsers[index];
							if (how === "drops") {
								delete browser.at;
								return;
							}
							const message = deriveRootMessage(
								facts,
								how === "hears" ? browser.at : undefined,
							);
							browser.held = applyRootMessage(browser.held, message);
							browser.at = version;
							const stale =
								delivery.stale === undefined
									? undefined
									: sent[sent.length - 1 - delivery.stale];
							if (stale) browser.held = applyRootMessage(browser.held, stale);
							checkHeld(browser.held, view, childOf);
						});
					});
				},
			),
			{
				numRuns: 200,
				examples: [
					// Two starts that each name the other's task, the first one repeated.
					[
						[
							{ t: "start", task: "a", run: "r1", bg: false, parent: "b" },
							{ t: "start", task: "b", run: "r1", bg: false, parent: "a" },
							{ t: "repeat", back: 7 },
						],
						[
							{
								browsers: ["hears", "hears"],
								learns: undefined,
								stale: undefined,
							},
						],
					],
				],
			},
		);
	});
});
