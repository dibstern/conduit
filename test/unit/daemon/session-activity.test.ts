// Failure modes: sessions-only changes never refresh search; unrelated advances
// refresh it; a dropped advance fails to recover a missed session change.
// The shared live-Server read (6zn97.4): a port the session does not list, or
// lists for another session, reads live; a listener whose pid or start time
// differs from the ledger's ServerKey (a reused port) reads live; a listed
// Server whose listener is gone reads live.
import { once } from "node:events";
import { createServer } from "node:net";
import { describe, it } from "@effect/vitest";
import { Clock, Effect, Layer, PubSub, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import {
	DaemonEventBusLive,
	DaemonEventBusTag,
} from "../../../src/lib/domain/daemon/Services/daemon-pubsub.js";
import {
	liveServerOn,
	makeSessionActivity,
	SessionActivityDaemonLive,
	SessionActivityTag,
} from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { listenerOn } from "../../../src/lib/domain/persistence/Services/port-watcher.js";
import {
	SessionEventBusLive,
	SessionEventBusTag,
} from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import {
	type LedgerTaskRun,
	ledgerTask,
	type TaskKey,
} from "../../../src/lib/provider/run-ledger/run-ledger-model.js";
import { EventDelivery } from "../../../src/lib/server/event-audiences.js";
import { publishLedgerTasks } from "../../helpers/ledger-tasks.js";

describe("Session Activity", () => {
	const run = (
		taskId: string,
		runId: string,
		more: Partial<LedgerTaskRun> = {},
	): LedgerTaskRun => ({
		key: { taskId, runId },
		taskType: "local_agent",
		kind: "subagent",
		description: `${taskId} ${runId}`,
		state: "open",
		checking: false,
		paused: false,
		pausedMs: 0,
		backgrounded: true,
		ambient: false,
		openedAt: 1,
		...more,
	});

	it.effect(
		"refreshes search for sessions-only, sidebar and dropped advances",
		() =>
			Effect.gen(function* () {
				const daemon = yield* DaemonEventBusTag;
				const sessions = yield* SessionEventBusTag;
				const events = yield* PubSub.subscribe(daemon);
				const changes: string[] = [];
				yield* Stream.fromSubscription(events).pipe(
					Stream.runForEach((event) =>
						Effect.sync(() => changes.push(event._tag)),
					),
					Effect.forkScoped,
				);
				const advance = {
					version: 1,
					projectIds: ["p"],
					sessionIds: ["s"],
					removedSessionIds: [],
				};
				yield* sessions.publishAdvance({
					...advance,
					collections: ["messages", "inputs"],
				});
				yield* TestClock.adjust("1 second");
				expect(changes).toEqual([]);
				yield* sessions.publishAdvance({
					...advance,
					collections: ["sessions"],
				});
				yield* TestClock.adjust("0 millis");
				expect(changes).toEqual(["DaemonSessionsChanged"]);
				yield* sessions.publishAdvance({
					...advance,
					collections: ["sidebar"],
				});
				yield* TestClock.adjust("1 second");
				expect(changes).toHaveLength(2);
				const dropped = {
					...advance,
					collections: [],
					dropped: true,
				};
				yield* sessions.publishAdvance(dropped);
				yield* TestClock.adjust("1 second");
				expect(changes).toHaveLength(3);
			}).pipe(
				Effect.provide(
					Layer.fresh(
						SessionActivityDaemonLive.pipe(
							Layer.provideMerge(
								Layer.merge(DaemonEventBusLive, SessionEventBusLive),
							),
						),
					),
				),
			),
	);
	it.effect(
		"follows live connection Interests through overlapping holds and release",
		() =>
			Effect.gen(function* () {
				const activity = yield* makeSessionActivity;
				const first = new EventDelivery();
				const second = new EventDelivery();
				const releaseFirst = activity.watchInterests(first);
				const releaseSecond = activity.watchInterests(second);
				const interests = {
					sessions: new Set(["session-a"]),
					projects: new Set(["project-a"]),
					ptys: new Map<string, ReadonlySet<string>>(),
				};
				const firstHold = first.subscription(interests);
				const overlap = first.subscription(interests);
				second.view(interests);
				expect(activity.connectionInterests.size).toBe(2);
				expect(activity.connectionInterests.get(first)).toEqual(interests);
				firstHold.release();
				expect(activity.connectionInterests.get(first)).toEqual(interests);
				overlap.update({ ...interests, sessions: new Set(["session-b"]) });
				expect(activity.connectionInterests.get(first)?.sessions).toEqual(
					new Set(["session-b"]),
				);
				expect(activity.connectionInterests.get(second)?.sessions).toEqual(
					new Set(["session-a"]),
				);
				first.close();
				expect(activity.connectionInterests.has(first)).toBe(false);
				expect(activity.connectionInterests.size).toBe(1);
				releaseFirst();
				releaseFirst();
				releaseSecond();
				second.view(interests);
				expect(activity.connectionInterests.size).toBe(0);
				expect(activity.hasViewers("session-a")).toBe(false);
			}),
	);

	it.effect(
		"signals each changed session and stays silent for unchanged state",
		() =>
			Effect.gen(function* () {
				const activity = yield* makeSessionActivity;
				const changes: string[] = [];
				const stream = yield* activity.subscribe;
				yield* stream.pipe(
					Stream.runForEach((id) => Effect.sync(() => changes.push(id))),
					Effect.forkScoped,
				);
				const background = {
					sessionId: "background",
					kind: "snapshot" as const,
					tasks: [
						{
							id: "task",
							type: "local_bash",
							description: "Watching files",
							firstSeenAt: 1,
						},
					],
				};
				publishLedgerTasks(activity.background, background);
				publishLedgerTasks(activity.background, background);
				// 8.2 (CONTRACT.md 2778-2781): a shell is work.
				expect(activity.background.backgroundOf("background")?.work).toBe(
					"working",
				);
				publishLedgerTasks(activity.background, {
					sessionId: "background",
					kind: "session-ended",
				});
				publishLedgerTasks(activity.background, {
					sessionId: "background",
					kind: "session-ended",
				});

				const compaction = canonicalEvent("session.compaction", "compaction", {
					sessionId: "compaction",
					state: "started",
					detail: "Making room",
				});
				activity.compactions.observe([compaction]);
				activity.compactions.observe([compaction]);
				expect(activity.compactions.compactingOf("compaction")).toBe(
					"Making room",
				);
				activity.compactions.observe([
					canonicalEvent("session.status", "compaction", {
						sessionId: "compaction",
						status: "idle",
					}),
				]);

				const retry = canonicalEvent("session.status", "retry", {
					sessionId: "retry",
					status: "retry",
					message: "Waiting for provider",
				});
				activity.retries.observe([retry]);
				activity.retries.observe([retry]);
				expect(activity.retries.retryingOf("retry")).toBe(
					"Waiting for provider",
				);
				activity.retries.observe([
					canonicalEvent("session.status", "retry", {
						sessionId: "retry",
						status: "idle",
					}),
				]);

				activity.hintDismissals.set("hint", 7);
				activity.hintDismissals.set("hint", 7);
				activity.hintDismissals.set("hint", 8);
				activity.hintDismissals.delete("missing");
				activity.hintDismissals.delete("hint");
				activity.hintDismissals.clear();
				activity.hintDismissals.set("hint-a", 1);
				activity.hintDismissals.set("hint-b", 2);
				activity.hintDismissals.clear();
				yield* TestClock.adjust("0 millis");
				expect(changes).toEqual([
					"background",
					"background",
					"compaction",
					"compaction",
					"retry",
					"retry",
					"hint",
					"hint",
					"hint",
					"hint-a",
					"hint-b",
					"hint-a",
					"hint-b",
				]);
				expect(activity.hintDismissals.size).toBe(0);
				expect(activity.background.backgroundOf("background")).toBeUndefined();
				expect(activity.compactions.compactingOf("compaction")).toBeUndefined();
				expect(activity.retries.retryingOf("retry")).toBeUndefined();
			}),
	);

	// 8.7 failure modes, now read from the Run Ledger's hand-over (82tn.32.30 deletes the interim
	// copy): a session-level awaited server leaves the session idle or calm; a serving one makes an
	// idle session read busy; a task the ledger classes serving reads working; the row's server list
	// or the Preview Gate's ports drift from the ledger; a gate link moves no row.
	it.effect(
		"reads Servers and their roles from the ledger's hand-over, with the gate's link (8.7)",
		() =>
			Effect.gen(function* () {
				const activity = yield* makeSessionActivity;
				const server = {
					key: { port: 3000, pid: 600, startedAt: 1 },
					command: "node server.js",
					cwd: "/w",
					source: "declared",
					role: "serving",
				} as const;
				const hand = (
					taskRuns: readonly LedgerTaskRun[],
					...servers: (typeof server | Record<string, unknown>)[]
				) =>
					activity.background.publish("s", { tag: "none" }, undefined, {
						taskRuns,
						servers: new Map(
							servers.map((entry) => [3000, { ...server, ...entry }]),
						),
					});
				const read = () => ({
					background: activity.background.backgroundOf("s"),
					label: activity.background.activityOf("s", {
						approvals: 0,
						questions: 0,
					}).label,
				});
				hand([], server);
				expect(read()).toEqual({ background: undefined, label: "background" });
				hand([], { role: "awaited" });
				expect(read()).toEqual({
					background: { work: "working", tasks: [] },
					label: "working",
				});
				const serving = [
					run("w1", "r1", { taskType: "local_workflow", kind: "workflow" }),
				];
				hand(serving, { taskKey: { taskId: "w1", runId: "r1" } });
				expect(read()).toMatchObject({
					background: { work: "monitoring" },
					label: "background",
				});
				hand(serving, {
					taskKey: { taskId: "w1", runId: "r1" },
					role: "awaited",
				});
				expect(read()).toMatchObject({
					background: { work: "working" },
					label: "working",
				});
				const moved: string[] = [];
				activity.onServersMoved.add((id) => moved.push(id));
				activity.gateUrls.set(3000, "https://box.ts.net:3000");
				expect(activity.background.ports()).toEqual(new Map([[3000, "s"]]));
				expect(
					activity.background.serversOf("s", activity.gateUrls),
				).toMatchObject([
					{ port: 3000, taskId: "w1", gateUrl: "https://box.ts.net:3000" },
				]);
				expect(moved).toEqual(["s"]);
				hand([]);
				expect(read()).toEqual({ background: undefined, label: "idle" });
				expect(activity.background.ports().size).toBe(0);
			}),
	);

	// hyx7k.4 review round 2, written before the code: a wake naming a task's later run shows an
	// earlier run's description; an open foreground Task Run never reaches Session Activity, so
	// the session reads idle while it works (F11); a foreground run joins the background counts.
	const noPrompts = { approvals: 0, questions: 0 };

	it.effect("names a wake by the run it names, not its task's first run", () =>
		Effect.gen(function* () {
			const { background } = yield* makeSessionActivity;
			background.publish("s", { tag: "none" }, undefined, {
				active: {
					runId: "wake",
					inputs: [],
					tag: "Running",
					origin: "wake",
					wakeTask: { taskId: "a", runId: "r2" },
				},
				taskRuns: [
					run("a", "r1", { state: "ended", outcome: "completed" }),
					run("a", "r2", { state: "ended", outcome: "completed" }),
				],
			});
			expect(background.backgroundOf("s")?.wakeRun).toEqual({ task: "a r2" });
		}),
	);

	// hyx7k.16: an older Claude CLI's wake names only a task. Run ids sort in the order runs opened; the
	// ledger holds a run it first saw ending after the later runs it opened.
	it.effect("names a wake that names only a task by its latest run", () =>
		Effect.gen(function* () {
			const { background } = yield* makeSessionActivity;
			for (const order of [
				["r1", "r2"],
				["r2", "r1"],
			]) {
				background.publish("s", { tag: "none" }, undefined, {
					active: {
						runId: "wake",
						inputs: [],
						tag: "Running",
						origin: "wake",
						wakeTask: { taskId: "a" },
					},
					taskRuns: order.map((runId) =>
						run("a", runId, { state: "ended", outcome: "completed" }),
					),
				});
				expect(background.backgroundOf("s")?.wakeRun).toEqual({ task: "a r2" });
			}
		}),
	);

	it.effect(
		"reads open foreground Task Runs from the ledger: work counts as working, never as a background task (F11)",
		() =>
			Effect.gen(function* () {
				const { background } = yield* makeSessionActivity;
				const listed = run("b", "r1");
				background.publish(
					"s",
					{
						tag: "live",
						label: "s-runner:1",
						tasks: [
							{
								key: listed.key,
								taskType: listed.taskType,
								description: listed.description,
								ambient: false,
								kind: "subagent",
								class: "work",
							},
						],
					},
					undefined,
					{ taskRuns: [run("a", "r1", { backgrounded: false }), listed] },
				);
				expect(
					background.backgroundOf("s")?.tasks.map((task) => task.id),
				).toEqual(["b"]);
				expect(background.activityOf("s", noPrompts).label).toBe("working");
				for (const quiet of [{ paused: true }, { ambient: true }]) {
					background.publish("s", { tag: "none" }, undefined, {
						taskRuns: [run("a", "r1", { backgrounded: false, ...quiet })],
					});
					expect(background.activityOf("s", noPrompts).label).toBe("idle");
					expect(background.backgroundOf("s")).toBeUndefined();
				}
				background.publish("s", { tag: "none" }, undefined, {
					taskRuns: [run("a", "r1", { backgrounded: false })],
				});
				expect(background.activityOf("s", noPrompts)).toMatchObject({
					foreground: "idle",
					label: "working",
				});
				// No background task, so the row shows no task chip and counts none.
				expect(background.backgroundOf("s")).toBeUndefined();
			}),
	);

	// conduit-test-hyx7k.14, written before the code. The ledger's Task Runs are the only tasks a row
	// shows. Failure modes: a list entry no Task Run holds shows as a task, listed or, once gone,
	// remembered as ended; a runner with such an entry reads idle or hides the runs the ledger
	// names; its confirm lists tasks, though more may run than those.
	describe("a list entry the ledger cannot name", () => {
		const listed = (key: TaskKey) => ({
			key,
			taskType: "local_agent",
			description: "Old build's agent",
			ambient: false,
		});
		const marked = { tag: "unknown", label: "s-runner:1" } as const;

		it.effect("shows as unknown background work, never as a task", () =>
			Effect.gen(function* () {
				const { background } = yield* makeSessionActivity;
				const bare = { tasks: [listed({ taskId: "old" })], at: 1 };
				background.publish("s", marked, bare, {});
				expect(background.backgroundOf("s")).toEqual({
					tasks: [],
					checking: true,
				});
				expect(background.activityOf("s", noPrompts)).toMatchObject({
					background: "unknown",
					label: "background",
				});
				expect(background.hasLiveWork("s")).toBe(true);
				background.publish(
					"s",
					{ tag: "none" },
					{ tasks: [], at: 2 },
					{
						active: {
							runId: "wake",
							inputs: [],
							origin: "wake",
							wakeTask: { taskId: "old" },
							tag: "Running",
						},
					},
				);
				expect(background.backgroundOf("s")).toEqual({
					tasks: [],
					wakeRun: {},
				});
			}),
		);

		it.effect(
			"leaves the runs the ledger names on the row, unconfirmable",
			() =>
				Effect.gen(function* () {
					const { background } = yield* makeSessionActivity;
					const named = run("a", "r1");
					background.publish(
						"s",
						{ ...marked, tasks: [ledgerTask(listed(named.key))] },
						{ tasks: [listed(named.key), listed({ taskId: "old" })], at: 1 },
						{
							taskRuns: [named],
							pendingConfirm: {
								step: "end_session",
								labels: [marked.label],
								snapshotEntry: 7,
								tasks: marked,
							},
						},
					);
					expect(background.backgroundOf("s")).toMatchObject({
						tasks: [{ id: "a", description: "a r1" }],
						checking: true,
						stopConfirm: { snapshotEntry: 7, step: "end_session" },
					});
					expect(background.backgroundOf("s")?.stopConfirm).not.toHaveProperty(
						"tasks",
					);
					expect(background.activityOf("s", noPrompts).label).toBe("working");
				}),
		);
	});

	it.effect(
		"keeps separate daemon instances isolated without a project store",
		() =>
			Effect.gen(function* () {
				const first = yield* makeSessionActivity;
				const second = yield* makeSessionActivity;
				publishLedgerTasks(first.background, {
					sessionId: "same-session-id",
					kind: "snapshot",
					tasks: [{ id: "task", type: "local_bash", description: "Watching" }],
				});
				first.hintDismissals.set("same-session-id", 1);
				expect(
					second.background.backgroundOf("same-session-id"),
				).toBeUndefined();
				expect(second.hintDismissals.has("same-session-id")).toBe(false);
			}),
	);

	it.effect(
		"publishes at most once per second with a final trailing refresh during continuous changes",
		() =>
			Effect.gen(function* () {
				const activity = yield* SessionActivityTag;
				const bus = yield* DaemonEventBusTag;
				const events = yield* PubSub.subscribe(bus);
				const publishedAt: number[] = [];
				yield* Stream.fromSubscription(events).pipe(
					Stream.filter((event) => event._tag === "DaemonSessionsChanged"),
					Stream.runForEach(() =>
						Clock.currentTimeMillis.pipe(
							Effect.tap((time) => Effect.sync(() => publishedAt.push(time))),
						),
					),
					Effect.forkScoped,
				);
				activity.changed("session-b");
				yield* TestClock.adjust("0 millis");
				expect(publishedAt).toEqual([0]);
				for (let step = 0; step < 12; step++) {
					yield* TestClock.adjust("200 millis");
					activity.changed("session-b");
					yield* TestClock.adjust("0 millis");
				}
				expect(publishedAt).toEqual([0, 1000, 2000]);
				yield* TestClock.adjust("599 millis");
				expect(publishedAt).toEqual([0, 1000, 2000]);
				yield* TestClock.adjust("1 millis");
				expect(publishedAt).toEqual([0, 1000, 2000, 3000]);
				yield* TestClock.adjust("2 seconds");
				expect(publishedAt).toEqual([0, 1000, 2000, 3000]);
			}).pipe(
				Effect.provide(
					Layer.fresh(
						SessionActivityDaemonLive.pipe(
							Layer.provideMerge(
								Layer.merge(DaemonEventBusLive, SessionEventBusLive),
							),
						),
					),
				),
			),
	);

	it.live(
		"reads a listed Server live only while its listener matches the ledger's key",
		() =>
			Effect.gen(function* () {
				const server = createServer();
				server.listen(0, "127.0.0.1");
				yield* Effect.promise(() => once(server, "listening"));
				const address = server.address();
				if (address === null || typeof address === "string")
					return yield* Effect.die("no port");
				const { port } = address;
				const listener = yield* listenerOn(port);
				if (listener === undefined)
					return yield* Effect.die("no listener read");
				const activity = yield* makeSessionActivity;
				const list = (key: typeof listener.server) =>
					activity.background.publish("s", { tag: "none" }, undefined, {
						servers: new Map([
							[
								port,
								{
									key,
									command: "node",
									cwd: "/w",
									source: "detected",
									role: "serving",
								},
							],
						]),
					});
				const read = (sessionId = "s", on = port) =>
					liveServerOn(activity, sessionId, on);
				list(listener.server);
				expect(yield* read()).toEqual(listener);
				expect(yield* read("other")).toBeUndefined();
				expect(yield* read("s", port + 1)).toBeUndefined();
				list({ ...listener.server, startedAt: listener.server.startedAt + 1 });
				expect(yield* read()).toBeUndefined();
				list({ ...listener.server, pid: listener.server.pid + 1 });
				expect(yield* read()).toBeUndefined();
				list(listener.server);
				server.close();
				yield* Effect.promise(() => once(server, "close"));
				expect(yield* read()).toBeUndefined();
			}),
	);
});
