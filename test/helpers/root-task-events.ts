import { Effect } from "effect";
import fc from "fast-check";
import type { EventPayloadMap } from "../../src/lib/contracts/stored-event.js";
import { makeCommitAndSignal } from "../../src/lib/persistence/effect/commit-and-signal.js";
import {
	type CanonicalEvent,
	canonicalEvent,
} from "../../src/lib/persistence/events.js";

// What a provider tells the store about one runtime root's Task Runs, committed through the real seam.

export const ROOT = "root";
export const LABEL = "rn:1";
export type Key = { readonly taskId: string; readonly runId: string };
type TaskEvent = EventPayloadMap["evidence.task_event"]["event"];

let clock = 1000;
/** A stamp later than every earlier one. */
export const at = (metadata = {}) => ({
	provider: "claude",
	createdAt: ++clock,
	metadata,
});
export const created = (
	id: string,
	more: Partial<EventPayloadMap["session.created"]> = {},
): CanonicalEvent =>
	canonicalEvent(
		"session.created",
		id,
		{ sessionId: id, title: id, provider: "claude", ...more },
		at(),
	);
export const process = (sessionId: string) =>
	canonicalEvent(
		"evidence.process_started",
		sessionId,
		{ runnerId: `rn-${sessionId}`, label: LABEL, reattached: false },
		at(),
	);
export const task = (key: Key, event: TaskEvent, sessionId = ROOT) =>
	canonicalEvent(
		"evidence.task_event",
		sessionId,
		{ label: LABEL, key, event },
		at(),
	);
export const key = (taskId: string) => ({ taskId, runId: `r-${taskId}` });
export const start = (
	taskId: string,
	more: Partial<Extract<TaskEvent, { tag: "started" }>> = {},
	sessionId = ROOT,
) =>
	task(
		key(taskId),
		{
			tag: "started",
			taskType: "local_agent",
			description: `Run ${taskId}`,
			backgrounded: true,
			ambient: false,
			toolCallId: `call-${taskId}`,
			...more,
		},
		sessionId,
	);
export const end = (taskId: string, sessionId = ROOT) =>
	task(key(taskId), { tag: "ended", outcome: "completed" }, sessionId);
/** The child session's own Run, naming the Task Run it is. */
export const childStarts = (sessionId: string, taskId: string) => {
	const runId = `run-${sessionId}-${taskId}`;
	return canonicalEvent(
		"run.started",
		sessionId,
		{ inputId: `in-${runId}`, requestedRunId: runId, taskRun: key(taskId) },
		at({ runId }),
	);
};
export const toolStarts = (
	taskId: string,
	input: EventPayloadMap["tool.started"]["input"],
	sessionId = ROOT,
) =>
	canonicalEvent(
		"tool.started",
		sessionId,
		{
			messageId: `m-${sessionId}-${taskId}`,
			partId: `p-${sessionId}-${taskId}`,
			toolName: "Bash",
			callId: `call-${taskId}`,
			input,
		},
		at(),
	);
export const bash = (command: string) => ({ tool: "Bash", command }) as const;
const SERVER = { pid: 7, startedAt: 7, port: 3000 };
/** The run's shell starts a server, which reads serving until it goes, whenever the shell ends. */
export const serves = (taskId: string, sessionId = ROOT) =>
	canonicalEvent(
		"evidence.server_seen",
		sessionId,
		{
			server: SERVER,
			command: "pnpm dev",
			cwd: "/work",
			taskKey: key(taskId),
			source: "detected",
		},
		at(),
	);
export const serverGone = (sessionId = ROOT) =>
	canonicalEvent("evidence.server_gone", sessionId, { server: SERVER }, at());
export const renamed = (sessionId: string, title: string) =>
	canonicalEvent("session.renamed", sessionId, { sessionId, title }, at());
export const deleted = (sessionId: string) =>
	canonicalEvent("session.deleted", sessionId, { sessionId }, at());
export const archived = (sessionId: string) =>
	canonicalEvent(
		"session.archived",
		sessionId,
		{ sessionId, automatic: false },
		at(),
	);
export const unarchived = (sessionId: string) =>
	canonicalEvent(
		"session.unarchived",
		sessionId,
		{ sessionId, cause: "manual" },
		at(),
	);

export const commit = (...events: CanonicalEvent[]) =>
	Effect.flatMap(makeCommitAndSignal, (commitAndSignal) =>
		commitAndSignal(events),
	);

export const seed = commit(
	created(ROOT),
	created("c1", { parentId: ROOT }),
	created("c2", { parentId: ROOT }),
	process(ROOT),
);
/**
 * One root's life as a provider tells it, for any `root`: `a` runs as c1, which launches `n`; `n`
 * runs as c2, which launches `e`; then `a` is resumed in c1 and launches `m`. `cuts` take parts of
 * it away again.
 */
export const story = (root: string) => {
	const [c1, c2] = [`${root}-c1`, `${root}-c2`];
	const resumed = { taskId: "a", runId: "s-a" };
	const prompt = (session: string, name: string, run: string) => () =>
		canonicalEvent(
			"message.created",
			session,
			{ messageId: `u-${session}-${name}`, role: "user", sessionId: session },
			at({ runId: `run-${session}-${run}` }),
		);
	const begins = (session: string, name: string, taskRun: Key) => () =>
		canonicalEvent(
			"run.started",
			session,
			{
				inputId: `u-${session}-${name}`,
				requestedRunId: `run-${session}-${name}`,
				taskRun,
			},
			at({ runId: `run-${session}-${name}` }),
		);
	const reply = (session: string, name: string, task: string) => () =>
		canonicalEvent(
			"message.created",
			session,
			{
				messageId: `m-${session}-${task}`,
				role: "assistant",
				sessionId: session,
				parentID: `u-${session}-${name}`,
			},
			at(),
		);
	const ids = (session: string, taskId: string) => ({
		messageId: `m-${session}-${taskId}`,
		partId: `p-${session}-${taskId}`,
	});
	const input = (session: string, taskId: string) => () =>
		canonicalEvent(
			"tool.running",
			session,
			{ ...ids(session, taskId), input: bash(`run ${taskId}`) },
			at(),
		);
	const removed = (session: string, taskId: string) => () =>
		canonicalEvent("message.part.removed", session, ids(session, taskId), at());
	const rewound = (session: string, messageId: string) => () =>
		canonicalEvent("session.rewind_committed", session, { messageId }, at());
	const forks = (sessionId: string, parentId: string) => () =>
		canonicalEvent("session.forked", sessionId, { sessionId, parentId }, at());
	return {
		seed: [
			created(root),
			created(c1, { parentId: root }),
			created(c2),
			process(root),
		],
		told: {
			"a's call": () => toolStarts("a", bash(""), root),
			"a's input": input(root, "a"),
			"a starts": () => start("a", {}, root),
			"c1's first prompt": prompt(c1, "1", "1"),
			"c1 is a": begins(c1, "1", key("a")),
			"c1's first reply": reply(c1, "1", "n"),
			"n's call": () => toolStarts("n", bash(""), c1),
			"n's input": input(c1, "n"),
			"n starts": () => start("n", {}, root),
			"c2 joins": () => created(c2, { parentId: c1 }),
			"c2's prompt": prompt(c2, "1", "1"),
			"c2 is n": begins(c2, "1", key("n")),
			"c2's reply": reply(c2, "1", "e"),
			"e's call": () => toolStarts("e", bash("run e"), c2),
			"e starts": () => start("e", {}, root),
			"e ends": () => end("e", root),
			"n ends": () => end("n", root),
			"a ends": () => end("a", root),
			"c1's first run ends": () =>
				canonicalEvent(
					"turn.completed",
					c1,
					{ messageId: `m-${c1}-n` },
					at({ runId: `run-${c1}-1` }),
				),
			"c1's second prompt, read in its first run": prompt(c1, "2", "1"),
			"c1's second reply": reply(c1, "2", "m"),
			"m's call": () => toolStarts("m", bash(""), c1),
			"m's input": input(c1, "m"),
			"m starts": () => start("m", {}, root),
			"m ends": () => end("m", root),
			"a resumes": () =>
				task(
					resumed,
					{
						tag: "started",
						taskType: "local_agent",
						description: "Run a again",
						backgrounded: true,
						ambient: false,
						toolCallId: "call-resume",
					},
					root,
				),
			"c1 is a again": begins(c1, "2", resumed),
			"c1's second prompt": prompt(c1, "2", "2"),
			"a ends again": () =>
				task(resumed, { tag: "ended", outcome: "completed" }, root),
			"s starts": () => start("s", { taskType: "local_bash" }, root),
			"s serves": () => serves("s", root),
			"s ends": () => end("s", root),
			"s's server goes": () => serverGone(root),
		} satisfies Record<string, () => CanonicalEvent>,
		cuts: {
			"n's call is removed": removed(c1, "n"),
			"a's call is removed": removed(root, "a"),
			"m's message is removed": () =>
				canonicalEvent("message.removed", c1, { messageId: `m-${c1}-m` }, at()),
			"c1 is rewound to its second prompt": rewound(c1, `u-${c1}-2`),
			"c1 is rewound to its first": rewound(c1, `u-${c1}-1`),
			"root is deleted": () => deleted(root),
			"c1 is deleted": () => deleted(c1),
			"c2 is deleted": () => deleted(c2),
			"c1 is a fork": forks(c1, root),
			"c2 is a fork": forks(c2, c1),
			"c1 is a side thread": () =>
				created(c1, { parentId: root, sideThread: true }),
			"c2 is a side thread": () =>
				created(c2, { parentId: c1, sideThread: true }),
		} satisfies Record<string, () => CanonicalEvent>,
	};
};
export type Told = keyof ReturnType<typeof story>["told"];
export type Cut = keyof ReturnType<typeof story>["cuts"];
const TOLD = Object.keys(story("").told) as Told[];
const CUTS = Object.keys(story("").cuts) as Cut[];

/** The sessions an event is about, which the store takes nothing more for once one is deleted. */
const sessionsIn = (name: Told | Cut): string[] => {
	if (/^c2 (joins|is a fork|is a side)/.test(name)) return ["c1", "c2"];
	if (/^(c2|e's call)/.test(name)) return ["c2"];
	if (/^c1 is a (fork|side)/.test(name)) return ["root", "c1"];
	return /^(c1|[nm]'s (call|input|message))/.test(name) ? ["c1"] : ["root"];
};

/** `names` without what is told of a session that is gone: a deletion takes its child sessions too. */
const ofTheLiving = (names: readonly (Told | Cut)[]) => {
	const parents = new Map<string, string | undefined>([
		["root", undefined],
		["c1", "root"],
		["c2", undefined],
	]);
	const forked = new Set<string>();
	const aside = new Set<string>();
	const drop = (id: string): void => {
		parents.delete(id);
		for (const [child, parent] of parents) if (parent === id) drop(child);
	};
	return names.filter((name) => {
		if (!sessionsIn(name).every((id) => parents.has(id))) return false;
		const id = name.slice(0, 2);
		if (name.endsWith(" is deleted")) {
			drop(name.replace(" is deleted", ""));
			return true;
		}
		if (name.endsWith(" is a fork")) forked.add(id);
		if (name.endsWith(" is a side thread")) aside.add(id);
		// A fork has no parent, unless it is a side thread, which keeps the one it was opened on.
		if (forked.has(id) && !aside.has(id)) parents.set(id, undefined);
		else if (name === "c2 joins" || name.endsWith(" is a side thread"))
			parents.set(id, id === "c1" ? "root" : "c1");
		return true;
	});
};

/** The story's events, each arriving any number of places late, with some cuts, in commits of up to 3. */
export const deliveries = fc
	.record({
		late: fc.array(fc.nat(TOLD.length), {
			minLength: TOLD.length,
			maxLength: TOLD.length,
		}),
		cuts: fc.array(fc.tuple(fc.constantFrom(...CUTS), fc.nat(TOLD.length)), {
			maxLength: 2,
		}),
		sizes: fc.infiniteStream(fc.integer({ min: 1, max: 3 })),
	})
	.map(({ late, cuts, sizes }) => {
		const order = ofTheLiving(
			[
				...TOLD.map((name, n) => ({ name, place: n + (late[n] ?? 0) })),
				...cuts.map(([name, place]) => ({ name, place })),
			]
				.sort((a, b) => a.place - b.place)
				.map(({ name }) => name),
		);
		const commits: (Told | Cut)[][] = [];
		while (order.length > 0) commits.push(order.splice(0, sizes.next().value));
		return commits;
	});
