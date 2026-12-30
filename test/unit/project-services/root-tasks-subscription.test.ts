import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import fc from "fast-check";
import { expect } from "vitest";
import type { RootMessage } from "../../../src/lib/contracts/root-tasks.js";
import type { EventPayloadMap } from "../../../src/lib/contracts/stored-event.js";
import type {
	Envelope,
	ReadModelRead,
} from "../../../src/lib/domain/project-services/Services/read-model-subscription.js";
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
	applyRootEnvelope,
	type HeldRoot,
	runKey,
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
// 10. a change that shows nothing new (a rename, text) is sent, or an ended run's class is not, when
//     the server that kept it serving goes away;
// 11. a launching row or a Child Session goes, by a removal, a rewind or a deletion, and a browser
//     keeps the detail, link or parent it gave; or a session deleted elsewhere sends the history;
// 12. nested work discovered after its parent task resumed shows under the task's later run;
// 13. a read overtakes the change that asked for it, and what it already sent is sent again;
// 14. what an ended run shows changes through a row nobody watches: the turn its call was made in
//     moves to a later Run, or a session joins or leaves the root;
// 15. the opened session joins another root, leaves its own or is deleted, and its browser stays on
//     the old root, keeps the old root's runs, or is never sent another message;
// 16. a snapshot does not begin the stream's memory again, so a run is left out or sent twice.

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
const SERVER = { pid: 7, startedAt: 7, port: 3000 };
/** The run's shell starts a server, which reads serving until it goes, whenever the shell ends. */
const serves = (taskId: string, sessionId = ROOT) =>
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
const serverGone = (sessionId = ROOT) =>
	canonicalEvent("evidence.server_gone", sessionId, { server: SERVER }, at());
const renamed = (sessionId: string, title: string) =>
	canonicalEvent("session.renamed", sessionId, { sessionId, title }, at());
const deleted = (sessionId: string) =>
	canonicalEvent("session.deleted", sessionId, { sessionId }, at());

const commit = (...events: CanonicalEvent[]) =>
	Effect.flatMap(makeCommitAndSignal, (commitAndSignal) =>
		commitAndSignal(events),
	);

/** Resolves once a stream asks the store for what one more change moved. */
const nextRead = (rootId = ROOT) =>
	Effect.callback<void>((resume) => {
		const heard = (read: unknown) => {
			const { source, kind } = read as ReadModelRead;
			if (source !== `root-tasks/${rootId}` || kind !== "window") return;
			unsubscribe("conduit:read-model-read", heard);
			resume(Effect.void);
		};
		subscribe("conduit:read-model-read", heard);
	});
/** Commits an event that shows nothing new, and waits until the stream has read past it. */
const commitUnseen = (event: () => CanonicalEvent) =>
	Effect.gen(function* () {
		// The second read is asked for once the first has been compared.
		for (const _ of [1, 2]) {
			const read = yield* nextRead().pipe(
				Effect.forkScoped({ startImmediately: true }),
			);
			yield* commit(event());
			yield* Fiber.join(read);
		}
	});

/** One browser on `sessionId`: every message it was sent, applied as it applies them. */
const open = (sessionId: string) =>
	Effect.gen(function* () {
		const queue = yield* Queue.unbounded<Envelope<RootMessage>>();
		yield* Stream.runForEach(subscribeRootTasks(sessionId), (envelope) =>
			Queue.offer(queue, envelope),
		).pipe(Effect.forkScoped);
		let held: HeldRoot | undefined;
		const take = Effect.map(Queue.take(queue), (envelope) => {
			held = applyRootEnvelope(held, envelope);
			return envelope;
		});
		const next: Effect.Effect<RootMessage> = Effect.gen(function* () {
			const envelope = yield* take;
			const message =
				envelope._tag === "snapshot"
					? envelope.rows[0]
					: envelope._tag === "upsert"
						? envelope.item
						: undefined;
			return message ?? (yield* next);
		});
		return {
			next,
			take,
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
				expect(first).not.toHaveProperty("version");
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
				yield* Effect.flatMap(open(ROOT), (gone) => gone.next);
				yield* commit(end("a"));
				yield* commit(end("b"), start("c"));
				const again = yield* open(ROOT);
				yield* again.next;
				expect(again.runs()).toEqual({ a: "ended", b: "ended", c: "open" });
			}),
		),
	);

	it.effect(
		"text, a rename and other roots' runs send nothing, though the store moved",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(created("other"), process("other"), start("a"));
					yield* commit(start("e"), end("e"));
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
					yield* commitUnseen(() => start(`x${clock}`, {}, "other"));
					yield* commitUnseen(() =>
						canonicalEvent(
							"text.delta",
							ROOT,
							{ messageId: "m1", partId: "t1", text: "hello" },
							at(),
						),
					);
					yield* commitUnseen(() => renamed("c1", `Title ${clock}`));
					yield* commit(end("a"));
					expect(yield* browser.next).toMatchObject({
						open: [],
						ended: [{ key: key("a") }],
					});
				}),
			),
	);

	it.effect(
		"a shell that ended stops reading as serving once its server goes away",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(start("a", { taskType: "local_bash" }), serves("a"));
					yield* commit(end("a"));
					const browser = yield* open(ROOT);
					expect(yield* browser.next).toMatchObject({
						ended: [{ key: key("a"), class: "serving" }],
						statuses: { [ROOT]: "serving" },
					});
					yield* commit(serverGone());
					expect(yield* browser.next).toMatchObject({
						ended: [{ key: key("a"), class: "work" }],
						statuses: { [ROOT]: "idle" },
					});
				}),
			),
	);

	it.effect(
		"an opened session takes its browser along when it joins a root, leaves it, or loses it",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(created("own"), process("own"));
					yield* commit(start("a"), start("e"), start("o", {}, "own"));
					yield* commit(end("e"));
					const browser = yield* open("own");
					expect((yield* browser.next).rootId).toBe("own");
					yield* commit(created("own", { parentId: ROOT }));
					while (browser.held()?.rootId !== ROOT) yield* browser.next;
					expect(browser.runs()).toEqual({ a: "open", e: "ended" });
					yield* commit(end("a"));
					while (browser.runs()["a"] !== "ended") yield* browser.next;
					yield* commit(
						canonicalEvent(
							"session.forked",
							"own",
							{ sessionId: "own", parentId: ROOT },
							at(),
						),
					);
					while (browser.held()?.rootId !== "own") yield* browser.next;
					expect(browser.runs()).toEqual({ o: "open" });
				}),
			),
	);

	it.effect(
		"a stream that fell behind sends every run, and starts its memory from there",
		() =>
			inStore(
				Effect.gen(function* () {
					yield* seed;
					yield* commit(start("a"), start("b"), start("c"), end("a"));
					const bus = yield* SessionEventBusTag;
					let behind = false;
					const browser = yield* open(ROOT).pipe(
						Effect.provideService(SessionEventBusTag, {
							...bus,
							subscribeAdvances: () =>
								Effect.map(
									bus.subscribeAdvances(),
									Stream.map((advance) => ({ ...advance, dropped: behind })),
								),
						}),
					);
					yield* browser.next;
					behind = true;
					yield* commit(end("b"));
					expect(tasks((yield* browser.next).ended)).toEqual(["a", "b"]);
					behind = false;
					yield* commit(end("c"));
					expect(tasks((yield* browser.next).ended)).toEqual(["c"]);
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
		"a removal sends no run it does not change, and another root's deletion nothing",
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
					expect(yield* browser.next).toMatchObject({
						ended: [],
						statuses: { c1: "idle" },
					});
					yield* commit(deleted("o1"));
					yield* commit(end("a"));
					expect(tasks((yield* browser.next).ended)).toEqual(["a"]);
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
				const sent: string[] = [];
				while (!sent.includes("b"))
					sent.push(...tasks((yield* browser.next).ended));
				yield* commit(end("c"));
				while (!sent.includes("c"))
					sent.push(...tasks((yield* browser.next).ended));
				expect(sent).toEqual(["a", "b", "c"]);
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

/**
 * One root's life as a provider tells it, for any `root`: `a` runs as c1, which launches `n`; `n`
 * runs as c2, which launches `e`; then `a` is resumed in c1 and launches `m`. `cuts` take parts of
 * it away again.
 */
const story = (root: string) => {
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
type Told = keyof ReturnType<typeof story>["told"];
type Cut = keyof ReturnType<typeof story>["cuts"];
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
const deliveries = fc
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

const shown = (held: HeldRoot | undefined) => ({
	rootId: held?.rootId,
	runs: Object.fromEntries(
		runsOf(held, held?.rootId ?? "").map((run) => [runKey(run.key), run]),
	),
	statuses: held?.statuses,
});

let roots = 0;
/**
 * After every commit, a browser that was there holds what one that opens now is given: one opened on
 * the root, one on a session that is a child from the start, and one on a session that joins later.
 */
const staysCurrent = (commits: readonly (readonly (Told | Cut)[])[]) =>
	Effect.scoped(
		Effect.gen(function* () {
			const root = `root${++roots}`;
			const { seed: first, told, cuts } = story(root);
			yield* commit(...first);
			const stayed = yield* Effect.forEach(
				[root, `${root}-c1`, `${root}-c2`],
				(sessionId) =>
					Effect.map(open(sessionId), (browser) => ({ sessionId, browser })),
			);
			for (const { browser } of stayed) yield* browser.next;
			for (const [n, names] of commits.entries()) {
				yield* commit(...names.map((name) => ({ ...told, ...cuts })[name]()));
				for (const { sessionId, browser } of stayed) {
					const fresh = yield* Effect.scoped(
						Effect.gen(function* () {
							const opened = yield* open(sessionId);
							while ((yield* opened.take)._tag !== "synchronized");
							return shown(opened.held());
						}),
					);
					const current = () => isDeepStrictEqual(shown(browser.held()), fresh);
					while (!current()) {
						// Real time: a change nobody announces sends nothing to wait for.
						const sent = yield* browser.take.pipe(
							Effect.timeoutOption("5 seconds"),
							TestClock.withLive,
						);
						if (sent._tag === "None") break;
					}
					expect(
						shown(browser.held()),
						`${sessionId} after ${JSON.stringify(commits.slice(0, n + 1))}`,
					).toEqual(fresh);
				}
			}
		}),
	);

describe("[hyx7k.5] a browser that stays holds what a browser that opens is given", () => {
	it.effect(
		"when a resumed child's transcript arrives before the start of its Run",
		() =>
			inStore(
				staysCurrent([
					["a starts", "c1's first prompt", "c1 is a", "a ends"],
					["c1's second prompt, read in its first run", "c1's second reply"],
					["m starts", "m's call", "m ends"],
					["a resumes", "c1 is a again"],
				]),
			),
	);

	it.effect(
		"when a server outlives its shell, and the opened session's parent is deleted",
		() =>
			inStore(
				staysCurrent([
					["a starts", "c1 is a", "s starts", "s serves"],
					["s ends"],
					["s's server goes"],
					["c2 joins"],
					["c1 is deleted"],
				]),
			),
	);

	it.effect(
		"after every commit, in any order the story arrives in",
		() =>
			inStore(
				Effect.gen(function* () {
					const context =
						yield* Effect.context<
							Effect.Services<ReturnType<typeof staysCurrent>>
						>();
					yield* Effect.promise(() =>
						fc.assert(
							fc.asyncProperty(deliveries, (commits) =>
								Effect.runPromiseWith(context)(staysCurrent(commits)),
							),
							{ numRuns: 60 },
						),
					);
				}),
			),
		120_000,
	);
});
