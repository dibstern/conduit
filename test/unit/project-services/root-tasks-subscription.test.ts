import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Layer, Queue, Stream } from "effect";
import { expect } from "vitest";
import type { RootMessage } from "../../../src/lib/contracts/root-tasks.js";
import type { EventPayloadMap } from "../../../src/lib/contracts/stored-event.js";
import type { Envelope } from "../../../src/lib/domain/project-services/Services/read-model-subscription.js";
import { subscribeRootTasks } from "../../../src/lib/domain/project-services/Services/root-tasks-subscription.js";
import { ConfigTag } from "../../../src/lib/domain/project-services/Services/services.js";
import {
	SessionEventBusLive,
	SessionEventBusTag,
} from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import {
	type CanonicalEvent,
	canonicalEvent,
} from "../../../src/lib/persistence/events.js";
import {
	applyRootMessage,
	type HeldRoot,
	runsOf,
} from "../../../src/lib/root-tasks.js";
import { makeMockConfig } from "../../helpers/mock-factories.js";

// hyx7k.5: a browser's stream of one runtime root's Task Runs, over the real store and commit seam.
// It reads the store alone, so nothing here opens a project or warms Session Activity. How it could
// fail:
// 1. a session is opened on a child and shows the child's runs, not its root's;
// 2. two children change one after the other before a browser connects, and one status is lost;
// 3. two runs end in one burst, or a root is opened mid-burst, and one end never arrives;
// 4. one change in a root with a long history sends the history again;
// 5. a Child Session, detail or parent learned after its run started, or ended, is not sent;
// 6. a reconnect leaves out what ended while the browser was away;
// 7. text streaming in the root, or a run in another root, sends a message;
// 8. a deleted child keeps its status, or a deleted root's runs stay;
// 9. a side thread's or a fork's runs join their source's, or a fork's copied tool row names them;
// 10. a store that held runs before versions were kept sends none of them;
// 11. a launching row or a Child Session goes, by a removal, a rewind or a deletion, and a browser
//     keeps the detail, link or parent it gave; or a session deleted elsewhere sends the history;
// 12. nested work discovered after its parent task resumed shows under the task's later run;
// 13. a read overtakes the change that asked for it, and what it already sent is sent again.

const ROOT = "root";
const LABEL = "rn:1";
type Key = { readonly taskId: string; readonly runId: string };
type TaskEvent = EventPayloadMap["evidence.task_event"]["event"];

const makeLayer = () => {
	const dir = mkdtempSync(join(tmpdir(), "conduit-root-tasks-"));
	return Layer.mergeAll(
		makePersistenceEffectLayer(
			join(dir, "events.db"),
			"test-project",
			undefined,
			SessionEventBusLive,
		),
		SessionEventBusLive,
		Layer.succeed(ConfigTag)(makeMockConfig({ slug: "test-project" })),
		Layer.effectDiscard(
			Effect.addFinalizer(() =>
				Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
			),
		),
	);
};

let clock = 1000;
const at = (metadata = {}) => ({
	provider: "claude",
	createdAt: ++clock,
	metadata,
});
const created = (
	id: string,
	more: Partial<EventPayloadMap["session.created"]> = {},
): CanonicalEvent =>
	canonicalEvent(
		"session.created",
		id,
		{ sessionId: id, title: id, provider: "claude", ...more },
		at(),
	);
const process = (sessionId: string) =>
	canonicalEvent(
		"evidence.process_started",
		sessionId,
		{ runnerId: `rn-${sessionId}`, label: LABEL, reattached: false },
		at(),
	);
const task = (key: Key, event: TaskEvent, sessionId = ROOT) =>
	canonicalEvent(
		"evidence.task_event",
		sessionId,
		{ label: LABEL, key, event },
		at(),
	);
const key = (taskId: string) => ({ taskId, runId: `r-${taskId}` });
const start = (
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
const end = (taskId: string, sessionId = ROOT) =>
	task(key(taskId), { tag: "ended", outcome: "completed" }, sessionId);
/** The child session's own Run, naming the Task Run it is. */
const childStarts = (sessionId: string, taskId: string) => {
	const runId = `run-${sessionId}-${taskId}`;
	return canonicalEvent(
		"run.started",
		sessionId,
		{ inputId: `in-${runId}`, requestedRunId: runId, taskRun: key(taskId) },
		at({ runId }),
	);
};
const toolStarts = (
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
const bash = (command: string) => ({ tool: "Bash", command }) as const;
const deleted = (sessionId: string) =>
	canonicalEvent("session.deleted", sessionId, { sessionId }, at());

const commit = (...events: CanonicalEvent[]) =>
	Effect.flatMap(makeCommitAndSignal, (commitAndSignal) =>
		commitAndSignal(events),
	);

/** One browser on `sessionId`: every message it was sent, applied as it applies them. */
const open = (sessionId: string, resumeFromSequence?: number) =>
	Effect.gen(function* () {
		const queue = yield* Queue.unbounded<Envelope<RootMessage>>();
		yield* Stream.runForEach(
			subscribeRootTasks({
				sessionId,
				...(resumeFromSequence === undefined ? {} : { resumeFromSequence }),
			}),
			(envelope) => Queue.offer(queue, envelope),
		).pipe(Effect.forkScoped);
		let held: HeldRoot | undefined;
		const next: Effect.Effect<RootMessage> = Effect.gen(function* () {
			const envelope = yield* Queue.take(queue);
			const message =
				envelope._tag === "snapshot"
					? envelope.rows[0]
					: envelope._tag === "upsert"
						? envelope.item
						: undefined;
			if (envelope._tag === "remove") {
				held = undefined;
				throw new Error(`${envelope.id} was removed`);
			}
			if (message === undefined) return yield* next;
			held = applyRootMessage(held, message);
			return message;
		});
		return {
			next,
			take: Queue.take(queue),
			/** The runs this browser holds, by task and state. */
			runs: () =>
				Object.fromEntries(
					runsOf(held, held?.rootId ?? "").map((run) => [
						run.key.taskId,
						run.state,
					]),
				),
			held: () => held,
		};
	});

const seed = commit(
	created(ROOT),
	created("c1", { parentId: ROOT }),
	created("c2", { parentId: ROOT }),
	process(ROOT),
);
const tasks = (runs: RootMessage["open"]) => runs.map((run) => run.key.taskId);
const inStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	effect.pipe(Effect.provide(makeLayer(), { local: true }));

describe("[hyx7k.5] a browser's stream of one root's Task Runs", () => {
	it.effect("a child opens its root's runs, its statuses included", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(start("a"), childStarts("c1", "a"), start("b"));
				yield* commit(end("b"));
				const browser = yield* open("c1");
				const first = yield* browser.next;
				expect(first).toMatchObject({
					rootId: ROOT,
					open: [{ key: key("a"), childSessionId: "c1" }],
					ended: [{ key: key("b"), outcome: "completed" }],
					statuses: { [ROOT]: "working", c1: "working", c2: "idle" },
				});
			}),
		),
	);

	it.effect(
		"a browser connecting after two children changed in turn gets both statuses",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(
						start("a"),
						start("b"),
						childStarts("c1", "a"),
						childStarts("c2", "b"),
					);
					yield* commit(task(key("a"), { tag: "updated", paused: true }));
					yield* commit(end("b"));
					const browser = yield* open(ROOT);
					expect((yield* browser.next).statuses).toEqual({
						[ROOT]: "paused",
						c1: "paused",
						c2: "idle",
					});
				}),
			),
	);

	it.effect(
		"two runs ending in one burst both reach a browser that was there and one that opened mid-burst",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(start("a"), start("b"), start("c"));
					const early = yield* open(ROOT);
					yield* early.next;
					yield* commit(end("a"));
					const late = yield* open(ROOT);
					yield* late.next;
					yield* commit(end("b"));
					for (const browser of [early, late]) {
						while (browser.runs()["b"] !== "ended") yield* browser.next;
						expect(browser.runs()).toEqual({
							a: "ended",
							b: "ended",
							c: "open",
						});
					}
				}),
			),
	);

	it.effect(
		"one change in a root with 200 ended runs sends that run and the open ones",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					const old = Array.from({ length: 200 }, (_, n) => `old${n}`);
					yield* commit(...old.map((id) => start(id)));
					yield* commit(...old.map((id) => end(id)));
					yield* commit(start("a"), start("b"));
					const browser = yield* open(ROOT);
					expect((yield* browser.next).ended).toHaveLength(200);
					yield* commit(end("a"));
					const change = yield* browser.next;
					expect(tasks(change.open)).toEqual(["b"]);
					expect(tasks(change.ended)).toEqual(["a"]);
				}),
			),
	);

	it.effect(
		"a Child Session and a detail learned after the run started, or ended, are sent with no list",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(start("a"), start("b"));
					yield* commit(end("b"));
					const browser = yield* open(ROOT);
					yield* browser.next;
					yield* commit(childStarts("c1", "a"));
					expect((yield* browser.next).open).toMatchObject([
						{ key: key("a"), childSessionId: "c1" },
					]);
					yield* commit(childStarts("c2", "b"));
					expect((yield* browser.next).ended).toMatchObject([
						{ key: key("b"), childSessionId: "c2" },
					]);
					yield* commit(
						toolStarts("a", {
							tool: "Task",
							description: "A",
							prompt: "a",
							subagentType: "reviewer",
						}),
					);
					expect((yield* browser.next).open).toMatchObject([
						{ detail: "reviewer" },
					]);
					yield* commit(
						toolStarts("b", { tool: "Bash", command: "pnpm test" }),
					);
					expect((yield* browser.next).ended).toMatchObject([
						{ detail: "pnpm test", childSessionId: "c2" },
					]);
				}),
			),
	);

	it.effect("a parent learned after its nested run was listed is sent", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(start("a"));
				yield* commit(
					canonicalEvent(
						"evidence.tasks_snapshot",
						ROOT,
						{
							label: LABEL,
							receivedAt: ++clock,
							tasks: ["a", "n"].map((id) => ({
								key: key(id),
								taskType: "local_agent",
								description: `Run ${id}`,
								ambient: false,
							})),
						},
						at(),
					),
				);
				const browser = yield* open(ROOT);
				expect(tasks((yield* browser.next).open)).toEqual(["a", "n"]);
				yield* commit(start("n", { parentTaskId: "a" }));
				expect((yield* browser.next).open).toMatchObject([
					{ key: key("a") },
					{ key: key("n"), parent: key("a") },
				]);
			}),
		),
	);

	it.effect(
		"a run whose start names no parent has the task whose session launched it, learned late or after its end",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(start("a"), start("n"), start("e"));
					yield* commit(end("e"));
					const browser = yield* open(ROOT);
					yield* browser.next;
					// The link first, then the call; and the call first, then the link.
					yield* commit(childStarts("c1", "a"));
					yield* browser.next;
					const call = { tool: "Bash", command: "sleep 15" } as const;
					yield* commit(toolStarts("n", call, "c1"));
					expect((yield* browser.next).open).toMatchObject([
						{ key: key("a") },
						{ key: key("n"), parent: { taskId: "a" }, detail: "sleep 15" },
					]);
					yield* commit(toolStarts("e", call, "c1"));
					expect((yield* browser.next).ended).toMatchObject([
						{ key: key("e"), parent: { taskId: "a" } },
					]);
					yield* commit(start("b"), start("m"), toolStarts("m", call, "c2"));
					expect((yield* browser.next).open.at(-1)?.parent).toBeUndefined();
					yield* commit(childStarts("c2", "b"));
					expect((yield* browser.next).open.at(-1)).toMatchObject({
						key: key("m"),
						parent: { taskId: "b" },
					});
				}),
			),
	);

	it.effect("a reconnect gets every run, the ones it missed included", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(start("a"), start("b"));
				const { version } = yield* (yield* open(ROOT)).next;
				yield* commit(end("a"));
				yield* commit(end("b"), start("c"));
				const again = yield* open(ROOT, version);
				yield* again.next;
				expect(again.runs()).toEqual({ a: "ended", b: "ended", c: "open" });
			}),
		),
	);

	it.effect("text and other roots' runs send nothing", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(created("other"), process("other"), start("a"));
				yield* commit(
					canonicalEvent(
						"message.created",
						ROOT,
						{ messageId: "m1", role: "assistant", sessionId: ROOT },
						at(),
					),
				);
				const browser = yield* open(ROOT);
				yield* browser.next;
				yield* commit(start("x", {}, "other"));
				yield* commit(
					canonicalEvent(
						"text.delta",
						ROOT,
						{ messageId: "m1", partId: "t1", text: "hello" },
						at(),
					),
				);
				yield* commit(end("a"));
				expect(tasks((yield* browser.next).ended)).toEqual(["a"]);
			}),
		),
	);

	it.effect("a deleted child loses its status, a deleted root its runs", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(start("a"));
				const browser = yield* open(ROOT);
				yield* browser.next;
				yield* commit(deleted("c2"));
				expect((yield* browser.next).statuses).toEqual({
					[ROOT]: "working",
					c1: "idle",
				});
				yield* commit(deleted(ROOT));
				expect(yield* browser.take).toMatchObject({ _tag: "remove", id: ROOT });
			}),
		),
	);

	it.effect.each([
		{
			by: "its part's removal",
			event: () =>
				["b", "e"].map((id) =>
					canonicalEvent(
						"message.part.removed",
						ROOT,
						{ messageId: `m-${ROOT}-b`, partId: `p-${ROOT}-${id}` },
						at(),
					),
				),
		},
		{
			by: "its message's removal",
			event: () => [
				canonicalEvent(
					"message.removed",
					ROOT,
					{ messageId: `m-${ROOT}-b` },
					at(),
				),
			],
		},
		{
			by: "a rewind",
			event: () => [
				canonicalEvent(
					"session.rewind_committed",
					ROOT,
					{ messageId: `m-${ROOT}-b` },
					at(),
				),
			],
		},
	])(
		"a launching row lost to $by takes its run's detail with it, open or ended",
		({ event }) =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(start("b"), toolStarts("b", bash("pnpm test")));
					yield* commit(
						start("e"),
						canonicalEvent(
							"tool.started",
							ROOT,
							{
								messageId: `m-${ROOT}-b`,
								partId: `p-${ROOT}-e`,
								toolName: "Bash",
								callId: "call-e",
								input: bash("pnpm lint"),
							},
							at(),
						),
						end("e"),
					);
					const browser = yield* open(ROOT);
					const details = () =>
						runsOf(browser.held(), ROOT).map((run) => run.detail);
					yield* browser.next;
					expect(details()).toEqual(["pnpm test", "pnpm lint"]);
					yield* commit(...event());
					yield* browser.next;
					expect(details()).toEqual([undefined, undefined]);
				}),
			),
	);

	it.effect(
		"an ended run loses the link and parent a deleted child session gave",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(start("a"), start("n"));
					yield* commit(
						childStarts("c1", "a"),
						toolStarts("n", bash("sleep 15"), "c1"),
					);
					yield* commit(end("n"), end("a"));
					const browser = yield* open(ROOT);
					yield* browser.next;
					const held = (taskId: string) =>
						runsOf(browser.held(), ROOT).find(
							(run) => run.key.taskId === taskId,
						);
					expect(held("a")?.childSessionId).toBe("c1");
					expect(held("n")).toMatchObject({
						parent: { taskId: "a" },
						detail: "sleep 15",
					});
					yield* commit(deleted("c1"));
					yield* browser.next;
					expect(held("a")).toMatchObject({ state: "ended" });
					expect(held("a")?.childSessionId).toBeUndefined();
					expect(held("n")?.parent).toBeUndefined();
					expect(held("n")?.detail).toBeUndefined();
				}),
			),
	);

	it.effect(
		"a removal sends the history once, and another root's deletion not at all",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(created("other"), created("o1", { parentId: "other" }));
					const old = Array.from({ length: 200 }, (_, n) => `old${n}`);
					yield* commit(...old.map((id) => start(id)));
					yield* commit(...old.map((id) => end(id)), start("a"), start("b"));
					const browser = yield* open(ROOT);
					yield* browser.next;
					yield* commit(deleted("c2"));
					expect((yield* browser.next).ended).toHaveLength(200);
					yield* commit(deleted("o1"));
					yield* commit(end("a"));
					let sent: string[] = [];
					while (!sent.includes("a"))
						sent = [...sent, ...tasks((yield* browser.next).ended)];
					expect(sent).toEqual(["a"]);
				}),
			),
	);

	it.effect(
		"nested work found after its parent task resumed belongs to the run that launched it",
		() =>
			inStore(
				Effect.gen(function* () {
					const resumed = { taskId: "a", runId: "s-a" };
					// A prompt opens the child's Run, and the reply under it makes the call.
					const says = (name: string, by: Key) => {
						const more = at({ runId: `run-${name}` });
						const message = (
							data: Omit<EventPayloadMap["message.created"], "sessionId">,
						) =>
							canonicalEvent(
								"message.created",
								"c1",
								{ ...data, sessionId: "c1" },
								more,
							);
						return [
							message({ messageId: `u-${name}`, role: "user" }),
							canonicalEvent(
								"run.started",
								"c1",
								{
									inputId: `u-${name}`,
									requestedRunId: `run-${name}`,
									taskRun: by,
								},
								more,
							),
							message({
								messageId: `m-c1-${name}`,
								role: "assistant",
								parentID: `u-${name}`,
							}),
							toolStarts(name, bash("sleep 15"), "c1"),
						];
					};
					yield* seed;
					yield* commit(start("a"), ...says("n", key("a")), end("a"));
					yield* commit(
						task(resumed, {
							tag: "started",
							taskType: "local_agent",
							description: "Run a",
							backgrounded: true,
							ambient: false,
							toolCallId: "call-resume",
						}),
						...says("m", resumed),
						start("n"),
						start("m"),
					);
					const browser = yield* open(ROOT);
					const { open: runs } = yield* browser.next;
					expect(
						Object.fromEntries(runs.map((run) => [run.key.taskId, run.parent])),
					).toMatchObject({ n: key("a"), m: resumed });
				}),
			),
	);

	it.effect("an end a read finds ahead of its change is sent once", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(start("a"), start("b"), start("c"));
				const bus = yield* SessionEventBusTag;
				const ahead = [end("b")];
				// The browser has the change that ended `a` in hand, unread, when `b` ends too.
				const browser = yield* open(ROOT).pipe(
					Effect.provideService(SessionEventBusTag, {
						...bus,
						subscribeAdvances: () =>
							Effect.map(
								bus.subscribeAdvances(),
								Stream.tap(() => commit(...ahead.splice(0)).pipe(Effect.orDie)),
							),
					}),
				);
				yield* browser.next;
				yield* commit(end("a"));
				expect(tasks((yield* browser.next).ended)).toEqual(["a", "b"]);
				yield* commit(end("c"));
				expect(tasks((yield* browser.next).ended)).toEqual(["c"]);
			}),
		),
	);

	it.effect("a side thread and a fork are roots of their own", () =>
		inStore(
			Effect.gen(function* () {
				yield* seed;
				yield* commit(
					toolStarts("a", { tool: "Bash", command: "pnpm dev" }),
					start("a", { taskType: "local_bash" }),
					created("side", {
						parentId: ROOT,
						forkedFrom: ROOT,
						sideThread: true,
					}),
					created("fork", { forkedFrom: ROOT }),
					toolStarts("a", { tool: "Bash", command: "a copy" }, "fork"),
				);
				const message = yield* (yield* open(ROOT)).next;
				expect(Object.keys(message.statuses).sort()).toEqual([
					"c1",
					"c2",
					ROOT,
				]);
				expect(message.open).toMatchObject([{ detail: "pnpm dev" }]);
				for (const own of ["side", "fork"]) {
					const root = yield* (yield* open(own)).next;
					expect(root).toMatchObject({
						rootId: own,
						open: [],
						ended: [],
						statuses: { [own]: "idle" },
					});
				}
			}),
		),
	);
});
