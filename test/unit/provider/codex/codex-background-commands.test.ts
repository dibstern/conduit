// conduit-test-hyx7k.12 (CONTRACT 8.3): the Codex runner turns the app-server's command frames into
// Task Run evidence. A command is a run once its own turn has completed without it; its key is its
// process id, then its item id. Each test replays recorded frames through the real runner.
// How it could fail:
// 1. a foreground command, which Codex lists while its turn runs, opens a run, or its end does;
// 2. a command that outlives its turn opens no run, its start does not say backgrounded, or a list
//    names it before its start;
// 3. an end is lost, reported before its start, or given the wrong outcome;
// 4. a list and an end cross: a stale list brings an ended command back, or a list that omits the
//    command first swallows its end;
// 5. a goal chain's command waits for the whole chain, or a wake turn's is missed;
// 6. a subagent thread's command opens a run no list of the main thread would ever name;
// 7. a list Codex fails to give loses a start or an end, or lets the runner idle out;
// 8. a list that says nothing new is sent again;
// 9. a process id used again keeps the key of the command that had it before;
// 10. a list Codex never answers holds back the starts and ends read after it, so a reconnected
//     daemon hears its tasks confirmed before them;
// 11. an app-server replaced while the daemon has yet to acknowledge a start or an end says it again;
// 12. a start or an end the daemon has yet to acknowledge holds up the frames behind it;
// 13. an app-server's death is not said, is said after the turn it fails, twice, or as Conduit's own
//     closing, or its terminals still hold the runner (hyx7k.8);
// 14. a list no app-server gave is sent, or a new one's own list is not.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Context, Deferred, Effect, Fiber, Layer, Option, Queue } from "effect";
import { SqlClient } from "effect/sql";
import { expect, vi } from "vitest";
import type {
	ProviderRuntimeEvent,
	ProviderRuntimeEventPayloadMap,
} from "../../../../src/lib/contracts/providers/provider-runtime-event.js";
import { makePersistenceEffectLayer } from "../../../../src/lib/persistence/effect/live.js";
import { connectClaudeRunner } from "../../../../src/lib/provider/claude/claude-runner-connection.js";
import { configuredClaudeConfigDir } from "../../../../src/lib/provider/claude/claude-sdk-env.js";
import type { AppServerTransport } from "../../../../src/lib/provider/codex/app-server/transport.js";
import { makeCodexSessionRunner } from "../../../../src/lib/provider/codex/codex-runner-payload.js";
import { makeRunnerAuthority } from "../../../../src/lib/provider/runner/runner-authority.js";
import type { RunnerLaunchCallbacks } from "../../../../src/lib/provider/runner/runner-host.js";
import { makeRunnerReceiptStore } from "../../../../src/lib/provider/runner/runner-receipts.js";
import { makeRunnerTaskTable } from "../../../../src/lib/provider/runner/runner-task-table.js";
import type { SessionOutput } from "../../../../src/lib/provider/runner/session-runner.js";
import {
	fixtureRows,
	type TraceRow,
} from "../../../helpers/codex-app-server.js";
import { startRunnerHost } from "../../../helpers/runner-host-fixture.js";

/** The replayed app-server: a trace answers every list, so its silence is made here. */
const appServer: {
	silent: boolean;
	/** What the runner says that silences it. */
	silencedBy?: string | undefined;
	transport?: AppServerTransport;
} = { silent: false };
vi.mock(
	import("../../../../src/lib/provider/codex/app-server/app-server.js"),
	async (original) => {
		const real = await original();
		return {
			...real,
			openAppServerTransport: (options) =>
				real.openAppServerTransport(options).pipe(
					Effect.map((transport) => {
						appServer.transport = transport;
						return {
							...transport,
							send: (message) =>
								appServer.silent &&
								JSON.stringify(message).includes("backgroundTerminals/list")
									? Effect.void
									: transport.send(message),
						};
					}),
				),
		};
	},
);

/** A capture without its exit: the app-server stays up past its last frame. */
const capture = (name: string) =>
	fixtureRows(name).filter(({ dir }) => dir !== "exit");
const captured = capture("background-terminals");
/** The rows from the first of one method to the first of another after it, both kept. */
const between = (rows: TraceRow[], from: number, method: string) =>
	rows.slice(
		from,
		rows.findIndex(
			({ message }, i) => i >= from && message?.method === method,
		) + 1,
	);
const sends = captured.flatMap(({ message }, i) =>
	message?.method === "turn/start" ? [i] : [],
);
/** The capture up to the end of its first turn, which leaves `call_bg` running. */
const firstTurn = between(captured, 0, "turn/completed");
const nextTurn = between(captured, sends[1] ?? 0, "turn/completed");
const THREAD = firstTurn.at(-1)?.message?.params?.["threadId"];

const command = (itemId: string, processId: string, text = "sleep 300") => ({
	itemId,
	processId,
	command: text,
	cwd: "/workspace",
	osPid: null,
	cpuPercent: null,
	rssKb: null,
});
type Command = ReturnType<typeof command>;
const BG = command("call_bg", "26952");

/** A recorded list, its reply the commands it names or Codex's error. */
const list = (at: number, reply: readonly Command[] | "error"): TraceRow[] => [
	{
		dir: "out",
		at,
		message: {
			id: 900 + at,
			method: "thread/backgroundTerminals/list",
			params: { threadId: THREAD },
		},
	},
	{
		dir: "in",
		at,
		message: {
			id: 900 + at,
			...(reply === "error"
				? { error: { code: -32603, message: "The list failed" } }
				: { result: { data: reply, nextCursor: null } }),
		},
	},
];
/** One of a command's own two frames, as captured. */
const item = (
	at: number,
	{ itemId, processId, command, cwd }: Command,
	turn: { readonly turnId: unknown; readonly threadId?: unknown },
	exitCode?: number,
): TraceRow => ({
	dir: "in",
	at,
	message: {
		method: exitCode === undefined ? "item/started" : "item/completed",
		params: {
			threadId: THREAD,
			...turn,
			item: {
				type: "commandExecution",
				id: itemId,
				command: `/bin/zsh -c '${command}'`,
				cwd,
				processId,
				source: "unifiedExecStartup",
				status:
					exitCode === undefined
						? "inProgress"
						: exitCode === 0
							? "completed"
							: "failed",
				commandActions: [],
				aggregatedOutput: null,
				exitCode: exitCode ?? null,
				durationMs: null,
			},
		},
	},
});
const turnIdOf = (rows: readonly TraceRow[]) =>
	(rows.at(-1)?.message?.params?.["turn"] as { id: string }).id;

/** What an evidence frame says of the thread's commands, in one line; undefined for any other. */
function said({ type, data }: ProviderRuntimeEvent): string | undefined {
	if (type === "evidence.tasks_snapshot") {
		const { tasks } = data as ProviderRuntimeEventPayloadMap[typeof type];
		return ["list", ...tasks.map(({ key }) => key.runId ?? "?")].join(" ");
	}
	if (type === "evidence.tasks_confirmed") return "confirmed";
	if (type === "evidence.query_ended") {
		const { asked } = data as ProviderRuntimeEventPayloadMap[typeof type];
		return asked ? "app-server closed" : "app-server died";
	}
	if (type === "turn.error") return "turn failed";
	if (type !== "evidence.task_event") return undefined;
	const { key, event } = data as ProviderRuntimeEventPayloadMap[typeof type];
	return [
		event.tag,
		`${key.taskId}/${key.runId}`,
		...(event.tag === "ended" ? [event.outcome] : []),
	].join(" ");
}

/** What is said of the commands on one side of the wire, and a wait for as much as expected. */
function transcript() {
	const evidence: ProviderRuntimeEvent[] = [];
	const lines: string[] = [];
	const waits: {
		readonly count: number;
		readonly heard: Deferred.Deferred<void>;
	}[] = [];
	return {
		evidence,
		/** The line an output adds, if it is evidence. */
		hear: (output: SessionOutput) => {
			const line = output.type === "event" ? said(output.event) : undefined;
			if (output.type !== "event" || line === undefined) return undefined;
			evidence.push(output.event);
			lines.push(line);
			for (const { count, heard } of waits)
				if (lines.length >= count) Deferred.doneUnsafe(heard, Effect.void);
			return line;
		},
		/** All that was said, once it is as much as expected. */
		says: (...expected: readonly string[]) =>
			Effect.gen(function* () {
				const heard = yield* Deferred.make<void>();
				waits.push({ count: expected.length, heard });
				if (lines.length < expected.length)
					yield* Deferred.await(heard).pipe(Effect.timeoutOption("5 seconds"));
				expect([...lines]).toEqual(expected);
			}),
	};
}

type Emit = Parameters<typeof makeCodexSessionRunner>[1];
type Make = (
	emit: Emit,
	callbacks?: Pick<RunnerLaunchCallbacks, "queryStarted" | "queryEnded">,
) => ReturnType<typeof makeCodexSessionRunner>;

/** The real host and spool around a runner, and a daemon that acknowledges all but `withheld`. */
const hosted = (withheld?: string) => {
	const daemon = transcript();
	const released = Deferred.makeUnsafe<void>();
	let host: Effect.Success<ReturnType<typeof startRunnerHost>>;
	/** The daemon's own memory of what it acknowledged, which a reconnect starts from. */
	let receipts: Effect.Success<ReturnType<typeof makeRunnerReceiptStore>>;
	let authority: Effect.Success<ReturnType<typeof makeRunnerAuthority>>;
	let drop: (() => void) | undefined;
	const connect = Effect.gen(function* () {
		const { grants } = yield* authority.adopt(
			[{ runnerId: "r-1", sessionId: "session-1" }],
			"live",
		);
		const grant = grants.get("r-1");
		if (!grant) return yield* Effect.die("The runner must have a grant");
		yield* connectClaudeRunner({
			socketPath: host.socketPath,
			sessionId: "session-1",
			runnerId: "r-1",
			deps: { workspaceRoot: host.directory, daemonConfigDir: host.directory },
			receipts,
			checkpoint: (operation) =>
				authority
					.guarded(grant, { kind: "evidence" }, operation)
					.pipe(Effect.map(Option.isSome)),
			runFork: Effect.runFork,
			onHello: (_hello, socket) =>
				Effect.sync(() => {
					drop = () => socket.destroy();
				}),
			emit: (output) =>
				Effect.suspend(() =>
					(daemon.hear(output) ?? "") === withheld
						? Deferred.await(released).pipe(Effect.as({}))
						: Effect.succeed({}),
				),
			onClose: () => {},
		});
	});
	const disconnect = Effect.suspend(() => {
		const close = drop;
		drop = undefined;
		return close ? host.closing(Effect.sync(close)) : Effect.void;
	});
	return {
		hears: daemon.says,
		start: (make: Make) =>
			Effect.gen(function* () {
				const store = yield* Layer.build(
					makePersistenceEffectLayer(":memory:", "test-project"),
				);
				receipts = yield* makeRunnerReceiptStore(
					Context.get(store, SqlClient.SqlClient),
				);
				authority = yield* makeRunnerAuthority(receipts);
				host = yield* startRunnerHost((callbacks, emit) =>
					make(emit, callbacks),
				);
				yield* Effect.addFinalizer(() => disconnect);
				yield* connect;
				return (yield* host.ready).runner;
			}),
		disconnect,
		connect,
		release: Deferred.succeed(released, undefined),
	};
};

/** A runner on one trace, whose frames wait for the gate to reach them. */
const replay = (
	rows: readonly TraceRow[],
	start: ReturnType<typeof hosted>["start"] | undefined = undefined,
) =>
	Effect.gen(function* () {
		const root = yield* Effect.acquireRelease(
			Effect.sync(() => mkdtempSync(join(tmpdir(), "codex-background-"))),
			(path) =>
				Effect.sync(() => rmSync(path, { recursive: true, force: true })),
		);
		const trace = join(root, "trace.jsonl");
		const record = (recorded: readonly TraceRow[]) =>
			writeFileSync(
				trace,
				recorded.map((row) => `${JSON.stringify(row)}\n`).join(""),
			);
		record(rows);
		const gate = join(root, "gate");
		const reach = (at: number) =>
			Effect.sync(() => writeFileSync(gate, String(at)));
		yield* reach(0);
		yield* Effect.acquireRelease(
			Effect.sync(() => {
				process.env["CONDUIT_CODEX_APP_SERVER_TRACE_GATE"] = gate;
			}),
			() =>
				Effect.sync(() => {
					delete process.env["CONDUIT_CODEX_APP_SERVER_TRACE_GATE"];
					appServer.silent = false;
					appServer.silencedBy = undefined;
				}),
		);
		const tasks = makeRunnerTaskTable();
		const { evidence, hear, says } = transcript();
		const ended = yield* Queue.unbounded<void>();
		const make: Make = (
			emit,
			callbacks = { queryStarted: () => {}, queryEnded: () => {} },
		) =>
			makeCodexSessionRunner(
				{
					workspaceRoot: root,
					daemonConfigDir: root,
					environment: () => ({
						CODEX_HOME: root,
						NODE_ENV: "test",
						CONDUIT_CODEX_APP_SERVER_TRACE: trace,
					}),
					tasks,
					queryStarted: callbacks.queryStarted,
					queryEnded: callbacks.queryEnded,
				},
				(output) =>
					Effect.suspend(() => {
						if (output.type === "release-sink")
							Queue.offerUnsafe(ended, undefined);
						const line = hear(output);
						if (line !== undefined && line === appServer.silencedBy)
							appServer.silent = true;
						return emit(output);
					}),
			);
		const runner = yield* start ? start(make) : make(() => Effect.succeed({}));
		let turns = 0;
		const input = {
			sessionId: "session-1",
			providerState: {},
			workspaceRoot: root,
			extraFolders: [],
			configDir: configuredClaudeConfigDir(root),
			folderSource: "account",
			model: { providerId: "codex", modelId: "gpt-5.4" },
			facts: {
				_tag: "Codex",
				skill: { _tag: "None" },
				truncate: { _tag: "None" },
			},
		} as const;
		return {
			tasks,
			evidence,
			says,
			reach,
			/** What the next app-server replays. */
			record: (next: readonly TraceRow[]) => Effect.sync(() => record(next)),
			/** Sends a turn and waits for its end, a goal's whole chain included. */
			send: Effect.suspend(() => {
				const n = ++turns;
				// As the runner host sends it: its sink outlives the turn.
				const sent = runner.executeNativeEffect({
					type: "send-turn",
					sinkId: `input-${n}`,
					aborted: false,
					input: {
						...input,
						inputId: `input-${n}`,
						runId: `run-${n}`,
						prompt: "Run a command",
						history: [],
					},
				});
				return sent.pipe(Effect.andThen(Queue.take(ended)));
			}),
			/** Opens the app-server with no turn, as a goal action made while none is live does. */
			warm: runner.executeNativeEffect({
				type: "pre-warm",
				sessionId: "session-1",
				input,
			}),
			/** Closes the app-server, as Conduit does for an account's change. */
			close: runner.executeNativeEffect({
				type: "end-session",
				sessionId: "session-1",
			}),
			stop: (taskId: string) =>
				runner.executeNativeEffect({
					type: "stop-task",
					sessionId: "session-1",
					taskId,
				}),
		};
	});

describe("Codex background commands as Task Run evidence (hyx7k.12)", () => {
	it.live("reports a captured session's commands, exactly", () =>
		Effect.gen(function* () {
			const { evidence, reach, says, send, stop, tasks } =
				yield* replay(captured);
			// Turn one leaves a command running, which Codex then terminates.
			const first = yield* Effect.forkChild(send);
			yield* reach(600);
			yield* says("list");
			yield* reach(1040);
			const one = ["list", "started 26952/call_bg", "list call_bg"];
			yield* says(...one);
			yield* Fiber.join(first);
			expect(evidence.slice(1).map(({ data }) => data)).toEqual([
				{
					label: "",
					key: { taskId: "26952", runId: "call_bg" },
					event: {
						tag: "started",
						taskType: "local_bash",
						description: "/bin/zsh -c 'sleep 300'",
						backgrounded: true,
						ambient: false,
						toolCallId: "call_bg",
						cwd: "/workspace",
					},
				},
				{
					label: "",
					tasks: [
						{
							key: { taskId: "26952", runId: "call_bg" },
							taskType: "local_bash",
							description: "sleep 300",
							ambient: false,
						},
					],
				},
			]);
			yield* reach(1041);
			yield* stop("26952");
			yield* reach(1043);
			const two = [...one, "ended 26952/call_bg failed", "list"];
			yield* says(...two);
			// Turn two's command ends in its turn, though a list named it. Turn three's outlives it.
			yield* reach(2071);
			yield* send;
			yield* reach(2569);
			yield* send;
			const three = [...two, "started 22431/call_late", "list call_late"];
			yield* says(...three);
			// The idle exit reads only the runner's task table (hyx7k.3).
			expect(tasks.held).toBe(true);
			yield* reach(5093);
			yield* says(...three, "ended 22431/call_late completed", "list");
			expect(tasks.held).toBe(false);
		}),
	);

	it.live("keeps an end that follows a list without its command", () =>
		Effect.gen(function* () {
			const { reach, says, send, stop } = yield* replay([
				...firstTurn,
				...list(1040, [BG]),
				// Codex's terminate and its reply.
				...captured.slice(firstTurn.length + 2, firstTurn.length + 4),
				...list(1041, []),
				item(2000, BG, { turnId: turnIdOf(firstTurn) }, 137),
			]);
			yield* reach(600);
			const turn = yield* Effect.forkChild(send);
			yield* says("list");
			yield* reach(1040);
			yield* Fiber.join(turn);
			const one = ["list", "started 26952/call_bg", "list call_bg"];
			yield* says(...one);
			yield* reach(1041);
			yield* stop("26952");
			yield* says(...one, "list");
			yield* reach(2000);
			yield* says(...one, "list", "ended 26952/call_bg failed");
		}),
	);

	it.live("leaves out an ended command a stale list still names", () =>
		Effect.gen(function* () {
			const { reach, says, send } = yield* replay([
				...firstTurn,
				...list(1040, [BG]),
				item(2000, BG, { turnId: turnIdOf(firstTurn) }, 0),
			]);
			yield* reach(600);
			const turn = yield* Effect.forkChild(send);
			yield* says("list");
			yield* reach(1040);
			yield* Fiber.join(turn);
			const one = ["list", "started 26952/call_bg", "list call_bg"];
			yield* says(...one);
			yield* reach(2000);
			yield* says(...one, "ended 26952/call_bg completed", "list");
		}),
	);

	it.live("starts a goal chain's command at its own turn's end", () =>
		Effect.gen(function* () {
			// Codex notified the goal, so the send need not set it.
			const chain = capture("goal-chain").filter(
				({ message }) =>
					message?.method !== "thread/goal/set" && !message?.result?.["goal"],
			);
			const completed = chain.findIndex(
				({ message }) => message?.method === "turn/completed",
			);
			const at = Number(chain[completed]?.["at"]);
			const turn = {
				threadId: chain[completed]?.message?.params?.["threadId"],
				turnId: turnIdOf(chain.slice(0, completed + 1)),
			};
			const { reach, says, send } = yield* replay([
				...chain.slice(0, completed),
				item(at - 2, BG, turn),
				...list(at - 1, [BG]),
				...chain.slice(completed),
			]);
			yield* reach(at - 1);
			const sent = yield* Effect.forkChild(send);
			yield* says("list");
			// The chain's next turn has yet to start, so the send still runs.
			yield* reach(at);
			const all = ["list", "started 26952/call_bg", "list call_bg"];
			yield* says(...all);
			expect(sent.pollUnsafe()).toBeUndefined();
			yield* reach(Number.MAX_SAFE_INTEGER);
			yield* Fiber.join(sent);
			yield* says(...all);
		}),
	);

	it.live(
		"starts a wake turn's command, on a process id used before, as a new run",
		() =>
			Effect.gen(function* () {
				// The item id sorts before the first run's.
				const again = command("call_aa", BG.processId);
				const turnId = turnIdOf(nextTurn);
				const wake = nextTurn
					.filter(({ message }) => message?.method === "turn/started")
					.map((row) => ({ ...row, at: 3000 }));
				const { reach, says, send } = yield* replay([
					...firstTurn,
					...list(1040, [BG]),
					item(2000, BG, { turnId: turnIdOf(firstTurn) }, 0),
					...list(2000, []),
					...wake,
					item(3000, again, { turnId }),
					...list(3000, [again]),
					...nextTurn.slice(-1).map((row) => ({ ...row, at: 4000 })),
				]);
				yield* reach(600);
				const turn = yield* Effect.forkChild(send);
				yield* says("list");
				yield* reach(1040);
				yield* Fiber.join(turn);
				const ran = ["list", "started 26952/call_bg", "list call_bg"];
				yield* says(...ran);
				yield* reach(2000);
				const one = [...ran, "ended 26952/call_bg completed", "list"];
				yield* says(...one);
				yield* reach(4000);
				yield* says(...one, "started 26952/call_aa", "list call_aa");
			}),
	);

	it.live("opens no run for a subagent thread's command", () =>
		Effect.gen(function* () {
			const spawn = capture("subagent-spawn");
			const child = spawn.findIndex(
				({ message }) =>
					message?.params?.["threadId"] === "fixture-subagent" &&
					message.method === "item/started" &&
					JSON.stringify(message).includes("commandExecution"),
			);
			// The last turn to end is the main thread's.
			const last = spawn
				.map(({ message }) => message?.method)
				.lastIndexOf("turn/completed");
			const { threadId, turnId } = spawn[child]?.message?.params ?? {};
			const main = {
				threadId: spawn[last]?.message?.params?.["threadId"],
				turnId: turnIdOf(spawn.slice(0, last + 1)),
			};
			const nested = command("call_nested", "4242");
			const { reach, says, send } = yield* replay([
				...spawn.slice(0, child),
				item(Number(spawn[child]?.["at"]), nested, { threadId, turnId }),
				// Its own end never comes, so it outlives the subagent's turn.
				...spawn
					.slice(child + 1, last)
					.filter(
						({ message }) =>
							!JSON.stringify(message).includes("commandExecution"),
					),
				item(Number(spawn[last]?.["at"]) - 1, BG, main),
				...list(Number(spawn[last]?.["at"]), [BG]),
				...spawn.slice(last),
			]);
			yield* reach(Number(spawn[last]?.["at"]) - 1);
			const sent = yield* Effect.forkChild(send);
			yield* says("list");
			yield* reach(Number.MAX_SAFE_INTEGER);
			yield* Fiber.join(sent);
			// The main thread's own command follows it, so the runner has read both.
			yield* says("list", "started 26952/call_bg", "list call_bg");
		}),
	);

	it.live("reports starts and ends whose lists failed, and stays up", () =>
		Effect.gen(function* () {
			const started = firstTurn.findIndex(
				({ message }) =>
					message?.method === "item/started" &&
					JSON.stringify(message).includes("commandExecution"),
			);
			const { reach, says, send, tasks } = yield* replay([
				...firstTurn.slice(0, started + 1),
				...list(527, [BG]),
				...firstTurn.slice(started + 1),
				...list(1040, "error"),
				item(2000, BG, { turnId: turnIdOf(firstTurn) }, 0),
			]);
			yield* reach(600);
			const turn = yield* Effect.forkChild(send);
			yield* says("list");
			yield* reach(1040);
			yield* Fiber.join(turn);
			yield* says("list", "started 26952/call_bg");
			expect(tasks.held).toBe(true);
			yield* reach(2000);
			yield* says(
				"list",
				"started 26952/call_bg",
				"ended 26952/call_bg completed",
			);
		}),
	);

	it.live("sends a list only when what it says of the runs has changed", () =>
		Effect.gen(function* () {
			const fg = command("call_fg", "93852", "sleep 1; echo fg");
			const third = captured.slice(sends[2]);
			const { reach, says, send } = yield* replay([
				...firstTurn,
				...list(1040, [BG]),
				// Turn two's command is listed beside the first and gone by its end.
				...nextTurn.flatMap((row) =>
					row.dir === "out" &&
					row.message?.method === "thread/backgroundTerminals/list"
						? list(Number(row["at"]), [BG, fg])
						: row.message?.result?.["data"]
							? []
							: [row],
				),
				...list(2071, [BG]),
				...between(third, 0, "turn/completed"),
				...list(2569, [
					command("call_late", "22431", "sleep 3; echo late"),
					BG,
				]),
			]);
			yield* reach(600);
			const turn = yield* Effect.forkChild(send);
			yield* says("list");
			yield* reach(1040);
			yield* Fiber.join(turn);
			const one = ["list", "started 26952/call_bg", "list call_bg"];
			yield* says(...one);
			yield* reach(2071);
			yield* send;
			yield* reach(2569);
			yield* send;
			yield* says(...one, "started 22431/call_late", "list call_late call_bg");
		}),
	);

	it.live(
		"delivers starts and ends behind a list Codex never answers, before the tasks are confirmed",
		() =>
			Effect.gen(function* () {
				const daemon = hosted();
				const { reach, says, send } = yield* replay(
					[...firstTurn, item(2000, BG, { turnId: turnIdOf(firstTurn) }, 0)],
					daemon.start,
				);
				yield* reach(600);
				const turn = yield* Effect.forkChild(send);
				yield* says("list");
				yield* daemon.hears("confirmed", "list");
				appServer.silent = true;
				yield* daemon.disconnect;
				yield* reach(2000);
				const facts = [
					"started 26952/call_bg",
					"ended 26952/call_bg completed",
				];
				yield* says("list", ...facts);
				yield* Fiber.join(turn);
				yield* daemon.connect;
				yield* daemon.hears("confirmed", "list", ...facts, "confirmed");
			}),
	);

	it.live(
		"says an end once when its app-server is replaced before the daemon acknowledges it",
		() =>
			Effect.gen(function* () {
				const end = "ended 26952/call_bg completed";
				const daemon = hosted(end);
				const { reach, record, says, send, warm } = yield* replay(
					[
						...firstTurn,
						...list(1040, [BG]),
						item(2000, BG, { turnId: turnIdOf(firstTurn) }, 0),
						{ dir: "exit", at: 2001, code: 1, signal: null },
					],
					daemon.start,
				);
				yield* reach(600);
				const turn = yield* Effect.forkChild(send);
				yield* says("list");
				yield* reach(1040);
				yield* Fiber.join(turn);
				const ran = ["list", "started 26952/call_bg", "list call_bg"];
				yield* says(...ran);
				appServer.silencedBy = end;
				yield* reach(2000);
				yield* says(...ran, end);
				yield* reach(2001);
				yield* appServer.transport?.exit ?? Effect.die("No app-server");
				const resumed = capture("resume-after-crash");
				const old = resumed.find(({ message }) => message?.params?.["threadId"])
					?.message?.params?.["threadId"];
				yield* record(
					JSON.parse(
						JSON.stringify(resumed).replaceAll(String(old), String(THREAD)),
					),
				);
				appServer.silent = false;
				appServer.silencedBy = undefined;
				const opened = yield* Effect.forkChild(warm);
				// The new app-server's own first list.
				yield* says(...ran, end, "list");
				yield* daemon.release;
				yield* Fiber.join(opened);
				yield* says(...ran, end, "list");
				yield* daemon.hears(
					"confirmed",
					...ran,
					end,
					"app-server died",
					"list",
				);
			}),
	);

	it.live("says an app-server died before the turn that fails with it", () =>
		Effect.gen(function* () {
			const daemon = hosted();
			const { reach, says, send, tasks } = yield* replay(
				[
					...firstTurn.slice(0, -1),
					...list(1040, [BG]),
					{ dir: "exit", at: 2001, code: 1, signal: null },
				],
				daemon.start,
			);
			yield* reach(1040);
			const turn = yield* Effect.forkChild(send);
			yield* says("list");
			yield* reach(2001);
			yield* Fiber.join(turn);
			yield* daemon.hears(
				"confirmed",
				"list",
				"app-server died",
				"turn failed",
			);
			expect(tasks.held).toBe(false);
		}),
	);

	it.live.each([
		["dies", "app-server died"],
		["is closed by Conduit", "app-server closed"],
	] as const)(
		"says an app-server %s once, and holds no runner for its commands",
		([how, end]) =>
			Effect.gen(function* () {
				const daemon = hosted();
				const { close, reach, says, send, tasks } = yield* replay(
					[
						...firstTurn,
						...list(1040, [BG]),
						{ dir: "exit", at: 2001, code: 1, signal: null },
					],
					daemon.start,
				);
				yield* reach(600);
				const turn = yield* Effect.forkChild(send);
				yield* says("list");
				yield* reach(1040);
				yield* Fiber.join(turn);
				const ran = ["list", "started 26952/call_bg", "list call_bg"];
				yield* says(...ran);
				expect(tasks.held).toBe(true);
				if (how === "dies") {
					yield* reach(2001);
					yield* daemon.hears("confirmed", ...ran, end);
				}
				yield* close;
				yield* daemon.hears("confirmed", ...ran, end);
				expect(tasks.held).toBe(false);
			}),
	);

	it.live("reads on while the daemon has yet to acknowledge an end", () =>
		Effect.gen(function* () {
			const end = "ended 26952/call_bg completed";
			const other = command("call_other", "31337");
			const turn = { turnId: turnIdOf(firstTurn) };
			const daemon = hosted(end);
			const { reach, says, send } = yield* replay(
				[
					...firstTurn.slice(0, -1),
					item(1039, other, turn),
					...list(1040, [BG, other]),
					...firstTurn.slice(-1),
					item(2000, BG, turn, 0),
					item(2000, other, turn, 0),
				],
				daemon.start,
			);
			yield* reach(600);
			const sent = yield* Effect.forkChild(send);
			yield* says("list");
			yield* reach(1040);
			yield* Fiber.join(sent);
			const ran = [
				"list",
				"started 26952/call_bg",
				"started 31337/call_other",
				"list call_bg call_other",
			];
			yield* says(...ran);
			appServer.silencedBy = end;
			yield* reach(2000);
			const ends = [end, "ended 31337/call_other completed"];
			yield* says(...ran, ...ends);
			yield* daemon.release;
			yield* daemon.hears("confirmed", ...ran, ...ends);
		}),
	);
});
