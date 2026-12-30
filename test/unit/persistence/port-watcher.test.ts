// The PortWatcher (CONTRACT.md 8.7, 8.2) against real SQLite and the arm, reading a memory process
// table, a /proc tree recorded on Linux, and the host's own table for a real node server. Reading
// processes and sockets is the process table's (test/fixture/linux-process-table.test.ts and
// test/fixtures/process-table-contract.ts). How the watcher could fail:
// 1. a failed listening, list or details read reads as "no servers", recording server_gone, or
//    records the part of the scan it read;
// 5. a pid is reused, or its start time differs, on a port it already holds, and the entry is
//    silently swapped instead of server_gone then server_seen;
// 6. a port changes hands to another process, and the same;
// 7. a port held under the hold time records server_seen;
// 8. the outermost marker in the ancestry wins, an unmarked port is recorded, or a marker naming no
//    session of this store is recorded;
// 9. one process's IPv4 and IPv6 listeners make two entries, or two processes on one port keep the
//    later-started;
// 10. after a restart the watcher records server_seen again for a server already in the ledger, or
//     never records server_gone for one that died while it was down;
// 11. servers read as known before the first successful scan and one hold;
// 12. a host whose every scan fails never reads as known, so auto-settle waits forever.
// 13. a server whose stdout is a Claude task's output file is not linked to that task, or a server
//     whose stdout is a terminal, another file, a `.output` file outside `tasks/`, or closed is.
// 14. a Codex shell's server (CODEX_THREAD_ID, the native thread id) is not attributed to the
//     session whose Codex binding holds that thread, or a native id is read as a Conduit id.
// 15. an OpenCode shell's server (CONDUIT_OPENCODE_SESSION_ID with CONDUIT_OPENCODE_INSTANCE_ID) is
//     not attributed to the session that instance binds to the native id, or another instance's
//     session with the same native id gets it.
// 16. a native marker no session here resolves (an unknown thread, another instance, an OpenCode
//     marker without its instance) is attributed or fails the scan instead of being ignored.
// 17. with agents nested (Claude inside a Codex shell, Codex inside a Claude shell), the outer
//     agent's marker wins over the innermost one.
// 23. a real kernel's /proc (a dual-stack tcp6 socket, real stat and environ, the recording
//     process's own fds) read through the Linux table loses the server, its start time, cwd or
//     task. test/fixtures/proc-linux-recorded is a /proc tree recorded from a Linux container by
//     its record.sh.
// 25. a reused pid's server is missed or misattributed to the exited process's session;
// 26. a process that starts listening after the first scan is never seen;
// 27. a failed read leaves the watcher holding what it missed, so the listener is never seen once
//     reads answer again;
// 28. an idle scan reads more than the listening sockets, or a scan reads the details of processes
//     outside its listeners' ancestry.
// 29. listenerOn reads a failed listening read as "nothing listens", so a failed scan relabels an
//     external OpenCode by its URL (conduit-test-819ve.23), or picks a later-started listener or
//     one whose process is gone, or reads a listener whose process is unreadable as none.
// 30. stillRuns reads a process as running once its pid is gone, reused by a later process, or a
//     zombie; or reads an unreadable process as gone, so a scan error ends an external OpenCode's
//     open work as lost (conduit-test-819ve.24).
// 31. a server a Codex background command runs is not linked to that command's open Task Run by
//     its cwd and command, or the link drops the run id, so a reused process id names both runs
//     (conduit-test-hyx7k.12).
// 32. a run that has ended, one of another cwd or command, or either of two that match gets it.
// 33. a server seen in its command's turn, before the Task Run opens at the turn's end, is never
//     linked, or a linked server is recorded again or loses its link once its run ends.
// 34. a listener marked by a session of a project this daemon does not serve has that session's
//     ledger read, so a record there this build cannot decode fails every scan.
// 36. a run whose late outcome is recorded after a newer run of its task is taken as the latest.
// 37. a server linked to a run stays on it once its task opens a later run (a resume), is recorded
//     again on every scan after, or moves to a run of another task.
import { spawn } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "@effect/vitest";
import { ConfigProvider, Context, Effect, Exit, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import type { EventPayloadMap } from "../../../src/lib/contracts/stored-event.js";
import {
	makeSessionActivity,
	SessionActivityTag,
} from "../../../src/lib/domain/daemon/Services/session-activity.js";
import {
	listenerOn,
	makePortWatcherLive,
	PortWatcher,
	stillRuns,
} from "../../../src/lib/domain/persistence/Services/port-watcher.js";
import {
	type CommitAndSignal,
	makeCommitAndSignal,
} from "../../../src/lib/persistence/effect/commit-and-signal.js";
import {
	makeUnboundEventStoreEffect,
	UnboundEventStoreEffectTag,
} from "../../../src/lib/persistence/effect/event-store-effect.js";
import {
	makePersistenceEffectLayer,
	type PersistenceEffectContext,
} from "../../../src/lib/persistence/effect/live.js";
import { ledgerTasksWakes } from "../../../src/lib/persistence/effect/run-ledger-arm.js";
import {
	createLedgerSession,
	loadLedgerView,
} from "../../../src/lib/persistence/effect/run-ledger-store.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import {
	type Details,
	HostProcessTable,
	type Listed,
	type Listener,
	makeLinuxProcessAdapter,
	makeMemoryProcessAdapter,
	makeProcessTable,
	makeProductionProcessTable,
	type Observed,
	ProcessStart,
	type ProcessTable,
	ProcessTableError,
} from "../../../src/lib/provider/runner/process-table.js";
import { makeSessionCreatedEvent } from "../../helpers/persistence-factories.js";

const INTERVAL_MS = 20;
const HOLD_MS = 100;

const T = {
	agent: "Mon Nov  2 08:00:00 2026",
	shell: "Mon Nov  2 08:00:01 2026",
	server: "Mon Nov  2 08:00:02 2026",
	later: "Mon Nov  2 08:30:00 2026",
} as const;
const at = (lstart: string) => Date.parse(lstart);
const start = (lstart: string) =>
	Schema.decodeUnknownSync(ProcessStart)({ startTime: lstart });

interface Proc {
	readonly pid: number;
	readonly ppid: number;
	readonly lstart: string;
	readonly command: string;
	readonly marker?: string;
	/** The file its stdout names, when it is open. */
	readonly stdout?: string;
	/** Further environment, as `NAME=value` words. */
	readonly env?: string;
}
/**
 * The world: s1's agent (500) runs a shell (501) that runs a node server (600, its env not visible,
 * as for a platform binary) and an inner agent marked s2 (510) running vite (610); an unmarked
 * process (900); a process marked with a session this store does not know (910).
 */
const world: readonly Proc[] = [
	{ pid: 500, ppid: 1, lstart: T.agent, command: "claude", marker: "s1" },
	{ pid: 501, ppid: 500, lstart: T.shell, command: "/bin/zsh -c npm run dev" },
	{ pid: 600, ppid: 501, lstart: T.server, command: "node server.js" },
	{ pid: 510, ppid: 501, lstart: T.shell, command: "claude", marker: "s2" },
	{ pid: 610, ppid: 510, lstart: T.server, command: "vite --port 5173" },
	{ pid: 900, ppid: 1, lstart: T.agent, command: "python -m http.server" },
	{ pid: 910, ppid: 1, lstart: T.agent, command: "node x", marker: "nope" },
];
/** [pid, ...sockets]: a bare port listens on IPv4 (a wildcard reads as loopback). */
type Listeners = readonly (readonly [number, ...(number | Listener)[]])[];
const v6 = (port: number): Listener => ({ port, host: "::1" });
type Read = "listening" | "list" | "details";

/** A memory process table over a world the test shows, logging each read and failing those asked. */
const fakeHost = () => {
	let procs: readonly Proc[] = [];
	let listeners: Listeners = [];
	const processes = new Map<number, Observed>();
	const failing = new Set<Read>();
	const reads: string[] = [];
	const read = <A>(kind: Read, log: string, answer: () => A) =>
		Effect.suspend(() => {
			reads.push(log);
			return failing.has(kind)
				? Effect.fail(new ProcessTableError({ reason: `${kind} failed` }))
				: Effect.succeed(answer());
		});
	const details = (p: Proc): Details => ({
		command: p.command,
		environment: new Map([
			["HOME", "/Users/u"],
			...(p.marker ? [["CONDUIT_SESSION_ID", p.marker] as const] : []),
			...(p.env?.split(" ") ?? []).map((word) => {
				const [name = "", ...value] = word.split("=");
				return [name, value.join("=")] as const;
			}),
		]),
		cwd: `/work/${p.pid}`,
		...(p.stdout === undefined ? {} : { stdout: p.stdout }),
	});
	const table = makeProcessTable(
		makeMemoryProcessAdapter({
			processes,
			listening: () =>
				read(
					"listening",
					"listening",
					() =>
						new Map(
							listeners.map(([pid, ...sockets]) => [
								pid,
								sockets.map((socket) =>
									typeof socket === "number"
										? { port: socket, host: "127.0.0.1" }
										: socket,
								),
							]),
						),
				),
			list: () =>
				read(
					"list",
					"list",
					() =>
						new Map<number, Listed>(
							procs.map((p) => [
								p.pid,
								{
									state: "running",
									pgid: p.pid,
									ppid: p.ppid,
									...start(p.lstart),
								},
							]),
						),
				),
			details: (pids) =>
				read(
					"details",
					`details ${pids.join(",")}`,
					() =>
						new Map(
							procs
								.filter((p) => pids.includes(p.pid))
								.map((p) => [p.pid, details(p)]),
						),
				),
		}),
	);
	return {
		table,
		show: (shown: { procs?: readonly Proc[]; listeners?: Listeners }) => {
			procs = shown.procs ?? procs;
			listeners = shown.listeners ?? listeners;
			processes.clear();
			for (const p of procs)
				processes.set(p.pid, {
					state: "running",
					pgid: p.pid,
					...start(p.lstart),
				});
		},
		/** Fails every read of `kind` until called again with undefined. */
		fail: (kind: Read | undefined) =>
			kind === undefined ? failing.clear() : failing.add(kind),
		/** Every read so far: listening, list, or `details <pids>`. */
		reads: () => [...reads],
		/** Scans begun so far: scan n is complete, write included, once scan n + 1 begins. */
		scans: () => reads.filter((kind) => kind === "listening").length,
	};
};
type Host = ReturnType<typeof fakeHost>;

const config = (intervalMs: number, holdMs: number) =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			CONDUIT_PORT_WATCH_INTERVAL_MS: String(intervalMs),
			CONDUIT_PORT_WATCH_HOLD_MS: String(holdMs),
		}),
	);

/** One store over the file with the watcher reading `table` until the body ends (a restart's unit). */
const open = <A, E>(
	file: string,
	table: ProcessTable,
	body: (
		commit: CommitAndSignal,
	) => Effect.Effect<
		A,
		E,
		PersistenceEffectContext | SessionActivityTag | PortWatcher
	>,
	[intervalMs, holdMs] = [INTERVAL_MS, HOLD_MS],
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const commit = yield* makeCommitAndSignal;
			// SessionActivity reads Servers from the ledger's hand-over, as the daemon wires it.
			const activity = yield* SessionActivityTag;
			ledgerTasksWakes.set(
				yield* SqlClient.SqlClient,
				new Set([
					(sessionId, tasks, ledger) =>
						void activity.background.publish(sessionId, tasks, ledger),
				]),
			);
			const watcher = yield* Layer.build(
				makePortWatcherLive(
					() => undefined,
					Effect.succeed(["test-project"]),
				).pipe(
					Layer.provide(
						Layer.effect(
							UnboundEventStoreEffectTag,
							makeUnboundEventStoreEffect,
						),
					),
				),
			);
			yield* Effect.forkScoped(Context.get(watcher, PortWatcher).watch);
			return yield* body(commit).pipe(Effect.provideContext(watcher));
		}),
	).pipe(
		Effect.provideService(HostProcessTable, table),
		Effect.provide(
			Layer.mergeAll(
				makePersistenceEffectLayer(file, "test-project"),
				config(intervalMs, holdMs),
				Layer.effect(SessionActivityTag, makeSessionActivity),
			),
		),
	);

const withDir = <A, E, R>(body: (dir: string) => Effect.Effect<A, E, R>) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "port-watcher-"))),
		body,
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
	);
/** A fresh store over a fake host, as `open` with the world shown by `body`. */
const watch = <A, E>(
	body: (
		host: Host,
		commit: CommitAndSignal,
	) => Effect.Effect<
		A,
		E,
		PersistenceEffectContext | SessionActivityTag | PortWatcher
	>,
) =>
	withDir((dir) => {
		const host = fakeHost();
		return open(join(dir, "events.db"), host.table, (commit) =>
			body(host, commit),
		);
	});

/** Waits on the live clock until `ready` holds. */
const until = (ready: () => boolean) =>
	Effect.gen(function* () {
		while (!ready()) yield* Effect.sleep(5);
	}).pipe(Effect.timeout("8 seconds"));
/** Waits until `n` more scans have completed. */
const scans = (host: Host, n: number) => {
	const begun = host.scans();
	return until(() => host.scans() >= begun + n + 1);
};

const serverEvents = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;
	const rows = yield* sql<{
		session_id: string;
		type: string;
		data: string;
	}>`SELECT session_id, type, data FROM events WHERE type LIKE 'evidence.server_%'
		ORDER BY sequence`;
	return rows.map((row) => ({
		session: row.session_id,
		type: row.type.slice("evidence.".length),
		...(JSON.parse(row.data) as { readonly server?: unknown }),
	}));
});
/** Polls the events until `count` server events are stored. */
const eventsUntil = (count: number) =>
	Effect.gen(function* () {
		for (;;) {
			const events = yield* serverEvents;
			if (events.length >= count) return events;
			yield* Effect.sleep(5);
		}
	}).pipe(Effect.timeout("8 seconds"));
const serversOf = (sessionId: string) =>
	loadLedgerView(sessionId).pipe(
		Effect.map((view) => [...(view?.servers?.values() ?? [])]),
	);

const sessions = (commit: CommitAndSignal) =>
	commit(
		["s1", "s2"].map((id) =>
			makeSessionCreatedEvent(id, { provider: "claude", createdAt: 100 }),
		),
	);

/** Session "s1"'s Claude runner opens these runs of its tasks, in order. */
const claudeRuns = (
	commit: CommitAndSignal,
	keys: readonly { readonly taskId: string; readonly runId: string }[],
) => {
	const meta = { provider: "claude", createdAt: 100 };
	return commit([
		canonicalEvent(
			"evidence.process_started",
			"s1",
			{ runnerId: "rn", label: "rn:1", reattached: false },
			meta,
		),
		...keys.map((key) =>
			canonicalEvent(
				"evidence.task_event",
				"s1",
				{
					label: "rn:1",
					key,
					event: {
						tag: "started",
						taskType: "local_bash",
						description: "node server.js",
						backgrounded: true,
						ambient: false,
					},
				},
				meta,
			),
		),
	]);
};

const seen600 = {
	session: "s1",
	type: "server_seen",
	server: { pid: 600, startedAt: at(T.server), port: 3000 },
	command: "node server.js",
	cwd: "/work/600",
	source: "detected",
};
const gone600 = {
	session: "s1",
	type: "server_gone",
	server: seen600.server,
};

describe("listenerOn and stillRuns", () => {
	it.live(
		"30: stillRuns matches the table's pid, start time and state, and fails an unreadable process",
		() =>
			Effect.gen(function* () {
				const server = { pid: 600, startedAt: at(T.server) };
				const runs = (seen: Observed | undefined, key = server) =>
					stillRuns(key).pipe(
						Effect.provideService(
							HostProcessTable,
							makeProcessTable(
								makeMemoryProcessAdapter({
									processes: new Map(seen ? [[600, seen]] : []),
								}),
							),
						),
					);
				const running = { state: "running", ...start(T.server) } as const;
				return {
					live: yield* runs(running),
					reused: yield* runs(running, { ...server, startedAt: at(T.later) }),
					zombie: yield* runs({ ...running, state: "zombie" }),
					unknown: (yield* Effect.flip(runs({ state: "unknown" })))._tag,
					gone: yield* runs(undefined),
				};
			}).pipe(
				Effect.tap((read) =>
					Effect.sync(() => {
						expect(read).toEqual({
							live: true,
							reused: false,
							zombie: false,
							unknown: "ProcessTableError",
							gone: false,
						});
					}),
				),
			),
	);

	it.live(
		"29: listenerOn fails a failed listening read or an unreadable listener, and names the earliest-started live listener and its address",
		() =>
			Effect.gen(function* () {
				const host = fakeHost();
				const on = (port: number) =>
					listenerOn(port).pipe(
						Effect.provideService(HostProcessTable, host.table),
					);
				host.show({
					procs: [
						...world,
						{ pid: 620, ppid: 1, lstart: T.later, command: "later" },
					],
				});
				host.fail("listening");
				const failed = (yield* Effect.flip(on(3000)))._tag;
				host.fail(undefined);
				const none = yield* on(3000);
				// 999 has exited since its socket was listed.
				host.show({
					listeners: [
						[999, 3000],
						[620, 3000],
						[600, v6(3000)],
					],
				});
				const unreadable = listenerOn(3000).pipe(
					Effect.provideService(
						HostProcessTable,
						makeProcessTable(
							makeMemoryProcessAdapter({
								processes: new Map([[600, { state: "unknown" }]]),
								listening: () =>
									Effect.succeed(
										new Map([[600, [{ port: 3000, host: "127.0.0.1" }]]]),
									),
							}),
						),
					),
				);
				return {
					failed,
					none,
					found: yield* on(3000),
					unreadable: (yield* Effect.flip(unreadable))._tag,
				};
			}).pipe(
				Effect.tap((read) =>
					Effect.sync(() => {
						expect(read).toEqual({
							failed: "ProcessTableError",
							none: undefined,
							found: { server: seen600.server, host: "::1" },
							unreadable: "ProcessTableError",
						});
					}),
				),
			),
	);
});

describe("PortWatcher over a memory process table", () => {
	it.live.each(["listening", "list", "details"] as const)(
		"1, 27: a failed %s read records nothing, removes nothing, and holds nothing it missed",
		(kind) =>
			watch((host, commit) =>
				Effect.gen(function* () {
					yield* sessions(commit);
					host.show({
						procs: [
							...world,
							{ pid: 621, ppid: 501, lstart: T.server, command: "earlier" },
						],
						listeners: [[600, 3000]],
					});
					yield* eventsUntil(1);
					host.fail(kind);
					host.show({ listeners: [[621, 4000]] });
					yield* scans(host, HOLD_MS / INTERVAL_MS + 2);
					const failed = {
						events: yield* serverEvents,
						servers: yield* serversOf("s1"),
					};
					host.fail(undefined);
					return { failed, events: yield* eventsUntil(3) };
				}),
			).pipe(
				Effect.tap(({ failed, events }) =>
					Effect.sync(() => {
						expect(failed.events).toEqual([seen600]);
						expect(failed.servers.map((server) => server.key)).toEqual([
							seen600.server,
						]);
						expect(events).toEqual([
							seen600,
							gone600,
							{
								...seen600,
								server: { pid: 621, startedAt: at(T.server), port: 4000 },
								command: "earlier",
								cwd: "/work/621",
							},
						]);
					}),
				),
			),
	);

	it.live(
		"28: an idle scan reads only the listening sockets; a listener's scan reads only its ancestry's details",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					yield* sessions(commit);
					host.show({ procs: world });
					yield* scans(host, 3);
					const idle = host.reads();
					host.show({ listeners: [[600, 3000]] });
					yield* eventsUntil(1);
					yield* scans(host, 1);
					return { idle, busy: host.reads().slice(idle.length) };
				}),
			).pipe(
				Effect.tap(({ idle, busy }) =>
					Effect.sync(() => {
						expect(idle.length).toBeGreaterThanOrEqual(3);
						expect(new Set(idle)).toEqual(new Set(["listening"]));
						expect(new Set(busy)).toEqual(
							new Set(["listening", "list", "details 600,501,500"]),
						);
					}),
				),
			),
	);

	it.live(
		"25, 26: a process that starts listening after the first scan, and a pid reused by a marked server, are read afresh",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					yield* sessions(commit);
					host.show({ procs: world, listeners: [[900, 8080]] });
					yield* scans(host, 2);
					// 26: 600 ran unlistening through those scans.
					host.show({
						listeners: [
							[600, 3000],
							[900, 8080],
						],
					});
					yield* eventsUntil(1);
					// 25: 900 exits and its pid is reused by s2's vite, on the same port.
					host.show({
						procs: [
							...world.filter((p) => p.pid !== 900),
							{
								pid: 900,
								ppid: 510,
								lstart: T.later,
								command: "vite --port 8080",
							},
						],
					});
					return yield* eventsUntil(2);
				}),
			).pipe(
				Effect.tap((events) =>
					Effect.sync(() => {
						expect(events).toEqual([
							seen600,
							{
								session: "s2",
								type: "server_seen",
								server: { pid: 900, startedAt: at(T.later), port: 8080 },
								command: "vite --port 8080",
								cwd: "/work/900",
								source: "detected",
							},
						]);
					}),
				),
			),
	);

	it.live(
		"5, 6: a reused pid or a new process on a held port is server_gone then server_seen",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					yield* sessions(commit);
					host.show({ procs: world, listeners: [[600, 3000]] });
					yield* eventsUntil(1);
					// 5: pid 600 again, started later: a new ServerKey on the port.
					host.show({
						procs: [
							...world.filter((p) => p.pid !== 600),
							{ ...(world[2] as Proc), lstart: T.later },
						],
					});
					yield* eventsUntil(3);
					// 6: another process takes the port.
					host.show({
						procs: [
							...world,
							{
								pid: 601,
								ppid: 501,
								lstart: T.later,
								command: "node next.js",
							},
						],
						listeners: [[601, 3000]],
					});
					const events = yield* eventsUntil(5);
					// SessionActivity gets the write's Servers after its commit.
					const activity = yield* SessionActivityTag;
					const listed = () =>
						activity.background.serversOf("s1", activity.gateUrls);
					yield* until(() => listed()[0]?.pid === 601);
					return {
						events,
						servers: yield* serversOf("s1"),
						published: listed(),
					};
				}),
			).pipe(
				Effect.tap(({ events, servers, published }) =>
					Effect.sync(() => {
						expect(published).toEqual([
							{
								port: 3000,
								pid: 601,
								startedAt: at(T.later),
								command: "node next.js",
								cwd: "/work/601",
								source: "detected",
								role: "serving",
							},
						]);
						const reused = { pid: 600, startedAt: at(T.later), port: 3000 };
						const next = { pid: 601, startedAt: at(T.later), port: 3000 };
						expect(events).toEqual([
							seen600,
							gone600,
							{ ...seen600, server: reused },
							{ ...gone600, server: reused },
							{
								...seen600,
								server: next,
								command: "node next.js",
								cwd: "/work/601",
							},
						]);
						expect(servers.map((server) => server.key)).toEqual([next]);
					}),
				),
			),
	);

	it.live(
		"13: a server writing to a Claude task's output file is linked to that task's latest run; one with no run, or any other stdout, is session-level",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					yield* sessions(commit);
					yield* claudeRuns(commit, [
						{ taskId: "b1x2", runId: "toolu_1" },
						{ taskId: "b1x2", runId: "toolu_2" },
						{ taskId: "b3", runId: "toolu_3" },
					]);
					const tasks = "/private/tmp/claude-501/-w/s1/tasks";
					const shellChild = (pid: number, command: string): Proc => ({
						pid,
						ppid: 501,
						lstart: T.server,
						command,
					});
					host.show({
						procs: [
							...world.filter((p) => p.pid !== 600),
							{
								...shellChild(600, "node server.js"),
								stdout: `${tasks}/b1x2.output`,
							},
							{ ...shellChild(601, "a"), stdout: "/dev/ttys003" },
							{ ...shellChild(602, "b"), stdout: "/w/log.output" },
							shellChild(603, "c"),
							{
								...shellChild(604, "d"),
								stdout: `${tasks}/unopened.output`,
							},
						],
						listeners: [
							[600, 3000],
							[601, 3001],
							[602, 3002],
							[603, 3003],
							[604, 3004],
						],
					});
					yield* eventsUntil(5);
					return yield* serversOf("s1");
				}),
			).pipe(
				Effect.tap((servers) =>
					Effect.sync(() => {
						expect(
							servers
								.map(({ key, taskKey }) => [key.port, taskKey])
								.sort(([a], [b]) => Number(a) - Number(b)),
						).toEqual([
							[3000, { taskId: "b1x2", runId: "toolu_2" }],
							[3001, undefined],
							[3002, undefined],
							[3003, undefined],
							[3004, undefined],
						]);
					}),
				),
			),
	);

	it.live(
		"14, 15, 16, 17: Codex and OpenCode markers resolve through their provider binding; unresolvable ones are ignored; the innermost agent wins",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					yield* sessions(commit);
					const native = (id: string, provider: string, sid: string) =>
						canonicalEvent(
							"session.created",
							id,
							{ sessionId: id, title: id, provider, providerSessionId: sid },
							{ createdAt: 100 },
						);
					yield* commit([
						native("c1", "codex", "thread-c"),
						native("o1", "inst-a", "ses_native"),
						native("o2", "inst-c", "ses_native"),
					]);
					const proc = (
						pid: number,
						ppid: number,
						command: string,
						env?: string,
						marker?: string,
					): Proc => ({
						pid,
						ppid,
						lstart: T.server,
						command,
						...(env === undefined ? {} : { env }),
						...(marker === undefined ? {} : { marker }),
					});
					const codex = "CODEX_THREAD_ID=thread-c";
					const opencode = (instance: string) =>
						`CONDUIT_OPENCODE_INSTANCE_ID=${instance} CONDUIT_OPENCODE_SESSION_ID=ses_native`;
					host.show({
						procs: [
							proc(700, 1, "codex app-server"),
							proc(701, 700, "zsh", codex),
							proc(702, 701, "node a.js"),
							proc(
								720,
								1,
								"opencode serve",
								"CONDUIT_OPENCODE_INSTANCE_ID=inst-a",
							),
							proc(721, 720, "bash", opencode("inst-a")),
							proc(722, 721, "node b.js"),
							proc(731, 1, "bash", opencode("inst-b")),
							proc(732, 731, "node c.js"),
							proc(741, 1, "bash", "CODEX_THREAD_ID=thread-unknown"),
							proc(742, 741, "node d.js"),
							proc(746, 1, "bash", "CONDUIT_OPENCODE_SESSION_ID=ses_native"),
							proc(747, 746, "node e.js"),
							proc(750, 1, "zsh", codex),
							proc(751, 750, "claude", codex, "s2"),
							proc(752, 751, "node f.js", codex, "s2"),
							proc(760, 1, "zsh", undefined, "s1"),
							proc(761, 760, "codex", undefined, "s1"),
							proc(762, 761, "zsh", codex, "s1"),
							proc(763, 762, "node g.js"),
						],
						listeners: [
							[702, 4000],
							[722, 4001],
							[732, 4002],
							[742, 4003],
							[747, 4006],
							[752, 4004],
							[763, 4005],
						],
					});
					yield* eventsUntil(4);
					const ports = (id: string) =>
						serversOf(id).pipe(
							Effect.map((servers) =>
								servers.map(({ key }) => key.port).sort(),
							),
						);
					return {
						c1: yield* ports("c1"),
						o1: yield* ports("o1"),
						o2: yield* ports("o2"),
						s1: yield* ports("s1"),
						s2: yield* ports("s2"),
					};
				}),
			).pipe(
				Effect.tap((ports) =>
					Effect.sync(() => {
						expect(ports).toEqual({
							c1: [4000, 4005],
							o1: [4001],
							o2: [],
							s1: [],
							s2: [4004],
						});
					}),
				),
			),
	);

	/** A Codex session "c1" with an app-server, and evidence of its commands. */
	const codexCommands = (commit: CommitAndSignal) => {
		const meta = { provider: "codex", createdAt: 100 };
		const evidence = (
			taskId: string,
			runId: string,
			event: EventPayloadMap["evidence.task_event"]["event"],
		) =>
			commit([
				canonicalEvent(
					"evidence.task_event",
					"c1",
					{ label: "rn:1", key: { taskId, runId }, event },
					meta,
				),
			]);
		return {
			open: commit([
				canonicalEvent(
					"session.created",
					"c1",
					{
						sessionId: "c1",
						title: "c1",
						provider: "codex",
						providerSessionId: "thread-c",
					},
					meta,
				),
				canonicalEvent(
					"evidence.process_started",
					"c1",
					{ runnerId: "rn", label: "rn:1", reattached: false },
					meta,
				),
			]),
			started: (
				taskId: string,
				runId: string,
				description: string,
				cwd: string,
			) =>
				evidence(taskId, runId, {
					tag: "started",
					taskType: "local_bash",
					description,
					cwd,
					backgrounded: true,
					ambient: false,
				}),
			ended: (taskId: string, runId: string) =>
				evidence(taskId, runId, { tag: "ended", outcome: "completed" }),
		};
	};
	/** A Codex shell (pid - 1) running a server (pid) with `command`, listening on `port`. */
	const codexServer = (pid: number, port: number, command: string) => ({
		procs: [
			{
				pid: pid - 1,
				ppid: 1,
				lstart: T.shell,
				command: `/bin/zsh -lc ${command}`,
				env: "CODEX_THREAD_ID=thread-c",
			},
			{ pid, ppid: pid - 1, lstart: T.server, command: "node child.js" },
		],
		listener: [pid, port] as const,
	});

	it.live(
		"31, 32: a Codex command's server links to its open Task Run by cwd and command, and to no ended, other or ambiguous run",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					const commands = codexCommands(commit);
					yield* commands.open;
					// The process id 52 was used before: its earlier run ended.
					yield* commands.started("52", "call_z", "pnpm dev", "/work/801");
					yield* commands.ended("52", "call_z");
					yield* commands.started("52", "call_a", "pnpm dev", "/work/801");
					yield* commands.started("53", "call_b", "pnpm api", "/work/811");
					yield* commands.ended("53", "call_b");
					yield* commands.started("54", "call_c", "pnpm web", "/elsewhere");
					yield* commands.started("55", "call_d", "pnpm other", "/work/821");
					yield* commands.started("56", "call_e", "pnpm twin", "/work/831");
					yield* commands.started("57", "call_f", "pnpm twin", "/work/831");
					const servers = [
						codexServer(801, 4000, "pnpm dev"),
						codexServer(811, 4001, "pnpm api"),
						codexServer(821, 4002, "pnpm web"),
						codexServer(831, 4003, "pnpm twin"),
					];
					host.show({
						procs: servers.flatMap(({ procs }) => procs),
						listeners: servers.map(({ listener }) => listener),
					});
					yield* eventsUntil(4);
					return yield* serversOf("c1");
				}),
			).pipe(
				Effect.tap((servers) =>
					Effect.sync(() => {
						expect(
							servers
								.map(({ key, taskKey }) => [key.port, taskKey])
								.sort(([a], [b]) => Number(a) - Number(b)),
						).toEqual([
							[4000, { taskId: "52", runId: "call_a" }],
							[4001, undefined],
							[4002, undefined],
							[4003, undefined],
						]);
					}),
				),
			),
	);

	it.live(
		"[hyx7k.7] a Codex command that is stopping still links its server, and still makes two alike ambiguous",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					const commands = codexCommands(commit);
					yield* commands.open;
					yield* commands.started("52", "call_a", "pnpm dev", "/work/801");
					yield* commands.started("56", "call_e", "pnpm twin", "/work/831");
					yield* commands.started("57", "call_f", "pnpm twin", "/work/831");
					yield* commit([
						canonicalEvent(
							"tasks.stop_requested",
							"c1",
							{
								tasks: [
									{ taskId: "52", runId: "call_a" },
									{ taskId: "57", runId: "call_f" },
								],
							},
							{ provider: "codex", createdAt: 100 },
						),
					]);
					const servers = [
						codexServer(801, 4000, "pnpm dev"),
						codexServer(831, 4003, "pnpm twin"),
					];
					host.show({
						procs: servers.flatMap(({ procs }) => procs),
						listeners: servers.map(({ listener }) => listener),
					});
					yield* eventsUntil(2);
					return yield* serversOf("c1");
				}),
			).pipe(
				Effect.tap((servers) =>
					Effect.sync(() => {
						expect(
							new Map(servers.map(({ key, taskKey }) => [key.port, taskKey])),
						).toEqual(
							new Map([
								[4000, { taskId: "52", runId: "call_a" }],
								[4003, undefined],
							]),
						);
					}),
				),
			),
	);

	it.live(
		"33: a server seen before its command's Task Run opens is linked once it does, and keeps that link when the run ends",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					const commands = codexCommands(commit);
					yield* commands.open;
					const { procs, listener } = codexServer(801, 4000, "pnpm dev");
					host.show({ procs, listeners: [listener] });
					yield* eventsUntil(1);
					const inTurn = yield* serversOf("c1");
					yield* commands.started("52", "call_a", "pnpm dev", "/work/801");
					yield* eventsUntil(2);
					const linked = yield* serversOf("c1");
					yield* scans(host, 2);
					yield* commands.ended("52", "call_a");
					yield* scans(host, 2);
					return {
						inTurn,
						linked,
						ended: yield* serversOf("c1"),
						events: (yield* serverEvents).length,
					};
				}),
			).pipe(
				Effect.tap(({ inTurn, linked, ended, events }) =>
					Effect.sync(() => {
						expect(inTurn).toMatchObject([{ key: { port: 4000 } }]);
						expect(inTurn[0]?.taskKey).toBeUndefined();
						expect(linked).toMatchObject([
							{ taskKey: { taskId: "52", runId: "call_a" } },
						]);
						expect(ended).toEqual(linked);
						expect(events).toBe(2);
					}),
				),
			),
	);

	it.live(
		"35: a server an earlier build linked to its task alone is linked to that task's run",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					yield* sessions(commit);
					yield* claudeRuns(commit, [{ taskId: "b1x2", runId: "toolu_1" }]);
					host.show({
						procs: world.map((proc) =>
							proc.pid === 600
								? { ...proc, stdout: "/w/tasks/b1x2.output" }
								: proc,
						),
						listeners: [[600, 3000]],
					});
					// Scanned before it is recorded, so no scan under way reads it as gone.
					yield* scans(host, 0);
					const { server, command, cwd } = seen600;
					yield* commit([
						canonicalEvent(
							"evidence.server_seen",
							"s1",
							{
								server,
								command,
								cwd,
								taskKey: { taskId: "b1x2" },
								source: "detected",
							},
							{ provider: "claude", createdAt: 100 },
						),
					]);
					yield* eventsUntil(2);
					yield* scans(host, 2);
					return {
						servers: yield* serversOf("s1"),
						events: (yield* serverEvents).length,
					};
				}),
			).pipe(
				Effect.tap(({ servers, events }) =>
					Effect.sync(() => {
						expect(servers).toMatchObject([
							{ taskKey: { taskId: "b1x2", runId: "toolu_1" } },
						]);
						expect(events).toBe(2);
					}),
				),
			),
	);

	/** The server on port 3000 writes to task b1x2's output file. */
	const showTaskServer = (host: Host) =>
		host.show({
			procs: world.map((proc) =>
				proc.pid === 600 ? { ...proc, stdout: "/w/tasks/b1x2.output" } : proc,
			),
			listeners: [[600, 3000]],
		});
	const b1x2 = (runId: string) => ({ taskId: "b1x2", runId });

	it.live(
		"36: a server links to its task's latest run, though an earlier run's outcome was recorded after it",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					yield* sessions(commit);
					yield* claudeRuns(commit, [b1x2("toolu_2")]);
					yield* commit([
						canonicalEvent(
							"evidence.task_event",
							"s1",
							{
								label: "rn:1",
								key: b1x2("toolu_1"),
								event: { tag: "ended", outcome: "completed" },
							},
							{ provider: "claude", createdAt: 100 },
						),
					]);
					const runs = (yield* loadLedgerView("s1"))?.taskRuns;
					showTaskServer(host);
					yield* eventsUntil(1);
					return { runs, servers: yield* serversOf("s1") };
				}),
			).pipe(
				Effect.tap(({ runs, servers }) =>
					Effect.sync(() => {
						expect(runs).toMatchObject([
							{ key: b1x2("toolu_2"), state: "open" },
							{ key: b1x2("toolu_1"), state: "ended" },
						]);
						expect(servers).toMatchObject([{ taskKey: b1x2("toolu_2") }]);
					}),
				),
			),
	);

	it.live(
		"37: a linked server moves to its task's later run, once, and to no other task's",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					yield* sessions(commit);
					yield* claudeRuns(commit, [b1x2("toolu_1")]);
					showTaskServer(host);
					yield* eventsUntil(1);
					const first = yield* serversOf("s1");
					yield* claudeRuns(commit, [
						b1x2("toolu_2"),
						{ taskId: "b3", runId: "toolu_3" },
					]);
					yield* eventsUntil(2);
					yield* scans(host, 2);
					const view = yield* loadLedgerView("s1");
					return { first, view, events: (yield* serverEvents).length };
				}),
			).pipe(
				Effect.tap(({ first, view, events }) =>
					Effect.sync(() => {
						expect(first).toMatchObject([{ taskKey: b1x2("toolu_1") }]);
						expect([...(view?.servers?.values() ?? [])]).toMatchObject([
							{ taskKey: b1x2("toolu_2") },
						]);
						// The resumed run serves; the other task's is still work.
						expect(view?.tasks).toMatchObject({
							tasks: [
								{ key: b1x2("toolu_2"), class: "serving" },
								{ key: { taskId: "b3" }, class: "work" },
							],
						});
						expect(events).toBe(2);
					}),
				),
			),
	);

	it.live(
		"37: a server linked to one Codex command stays on it when another of the same command and directory opens",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					const commands = codexCommands(commit);
					yield* commands.open;
					yield* commands.started("52", "call_a", "pnpm dev", "/work/801");
					const { procs, listener } = codexServer(801, 4000, "pnpm dev");
					host.show({ procs, listeners: [listener] });
					yield* eventsUntil(1);
					yield* commands.ended("52", "call_a");
					yield* commands.started("53", "call_b", "pnpm dev", "/work/801");
					yield* scans(host, 3);
					return {
						servers: yield* serversOf("c1"),
						events: (yield* serverEvents).length,
					};
				}),
			).pipe(
				Effect.tap(({ servers, events }) =>
					Effect.sync(() => {
						expect(servers).toMatchObject([
							{ taskKey: { taskId: "52", runId: "call_a" } },
						]);
						expect(events).toBe(1);
					}),
				),
			),
	);

	it.live(
		"34: an unserved session's unreadable ledger does not keep a served session's server from going",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					yield* sessions(commit);
					const sql = yield* SqlClient.SqlClient;
					yield* sql`UPDATE sessions SET project_id = 'elsewhere' WHERE id = 's2'`;
					yield* createLedgerSession("s2", "claude");
					yield* sql`INSERT INTO run_ledger_records (session_id, kind, key, value_json)
						VALUES ('s2', 'server', '5173', '{')`;
					const unreadable = yield* Effect.exit(loadLedgerView("s2"));
					host.show({ procs: world, listeners: [[600, 3000]] });
					yield* eventsUntil(1);
					host.show({ listeners: [[610, 5173]] });
					yield* scans(host, 2);
					return { unreadable, events: yield* serverEvents };
				}),
			).pipe(
				Effect.tap(({ unreadable, events }) =>
					Effect.sync(() => {
						expect(Exit.isFailure(unreadable)).toBe(true);
						expect(events).toEqual([seen600, gone600]);
					}),
				),
			),
	);

	it.live(
		"7, 8, 9: the hold, the innermost marker, one entry per port, unmarked and unknown ignored",
		() =>
			watch((host, commit) =>
				Effect.gen(function* () {
					yield* sessions(commit);
					host.show({
						procs: [
							...world,
							{ pid: 620, ppid: 501, lstart: T.later, command: "later" },
							{ pid: 621, ppid: 501, lstart: T.server, command: "earlier" },
							{ pid: 630, ppid: 501, lstart: T.server, command: "brief" },
						],
						// 7: 630 holds 7000 for one scan only.
						listeners: [[630, 7000]],
					});
					yield* scans(host, 0);
					host.show({
						listeners: [
							[600, 3000, v6(3000), 3000],
							[610, v6(5173)],
							[620, 4000],
							[621, 4000],
							[900, 8080],
							[910, 9090],
						],
					});
					const events = yield* eventsUntil(3);
					// Several more holds: nothing else is recorded.
					yield* Effect.sleep(HOLD_MS * 3);
					return {
						events,
						after: yield* serverEvents,
						s1: yield* serversOf("s1"),
						s2: yield* serversOf("s2"),
					};
				}),
			).pipe(
				Effect.tap(({ events, after, s1, s2 }) =>
					Effect.sync(() => {
						expect(after).toEqual(events);
						expect(
							[...events].sort((a, b) =>
								JSON.stringify(a).localeCompare(JSON.stringify(b)),
							),
						).toEqual([
							seen600,
							{
								...seen600,
								server: { pid: 621, startedAt: at(T.server), port: 4000 },
								command: "earlier",
								cwd: "/work/621",
							},
							{
								session: "s2",
								type: "server_seen",
								server: { pid: 610, startedAt: at(T.server), port: 5173 },
								command: "vite --port 5173",
								cwd: "/work/610",
								source: "detected",
							},
						]);
						expect(s1.map((server) => server.key.port).sort()).toEqual([
							3000, 4000,
						]);
						expect(s2.map((server) => server.key.port)).toEqual([5173]);
					}),
				),
			),
	);

	it.live(
		"10, 11: a restart reads the ledger's servers, corrects them on its first scan, and is unknown until a hold",
		() =>
			withDir((dir) =>
				Effect.gen(function* () {
					const file = join(dir, "events.db");
					const host = fakeHost();
					host.show({
						procs: world,
						listeners: [
							[600, 3000],
							[610, 5173],
						],
					});
					yield* open(file, host.table, (commit) =>
						Effect.gen(function* () {
							yield* sessions(commit);
							yield* eventsUntil(2);
						}),
					);
					// Down: 610 exits. Up again with 600 still listening.
					host.show({ listeners: [[600, 3000]] });
					return yield* open(file, host.table, () =>
						Effect.gen(function* () {
							const { known } = yield* PortWatcher;
							const before = known();
							const events = yield* eventsUntil(3);
							yield* until(() => known() === true);
							yield* scans(host, 2);
							const activity = yield* SessionActivityTag;
							return {
								published: [...activity.background.ports().values()],
								before,
								events,
								after: yield* serverEvents,
								s1: yield* serversOf("s1"),
								s2: yield* serversOf("s2"),
							};
						}),
					);
				}),
			).pipe(
				Effect.tap(({ published, before, events, after, s1, s2 }) =>
					Effect.sync(() => {
						expect(published).toEqual(["s1"]);
						expect(before).toBe(false);
						expect(events.at(-1)).toMatchObject({
							session: "s2",
							type: "server_gone",
							server: { pid: 610, port: 5173 },
						});
						expect(after).toEqual(events);
						expect(s1.map((server) => server.key)).toEqual([seen600.server]);
						expect(s2).toEqual([]);
					}),
				),
			),
	);

	it.live(
		"12: a host whose every scan fails reads as known once the first hold has passed",
		() =>
			watch((host) =>
				Effect.gen(function* () {
					host.fail("listening");
					const { known } = yield* PortWatcher;
					const before = known();
					const started = Date.now();
					yield* until(() => known() === true);
					return { before, waited: Date.now() - started };
				}),
			).pipe(
				Effect.tap(({ before, waited }) =>
					Effect.sync(() => {
						expect(before).toBe(false);
						expect(waited).toBeGreaterThanOrEqual(HOLD_MS - INTERVAL_MS);
					}),
				),
			),
	);
});

describe("PortWatcher over a /proc tree recorded on Linux", () => {
	it.live(
		"23: a marked server in a real kernel's /proc is seen with its start time, command, cwd and task",
		() =>
			withDir((dir) =>
				Effect.gen(function* () {
					const recorded = join(
						import.meta.dirname,
						"../../fixtures/proc-linux-recorded",
					);
					const meta = JSON.parse(
						readFileSync(join(recorded, "meta.json"), "utf8"),
					) as { uid: number; pid: number; port: number; startedMs: number };
					const proc = join(dir, "proc");
					cpSync(join(recorded, "proc"), proc, {
						recursive: true,
						verbatimSymlinks: true,
					});
					const links = JSON.parse(
						readFileSync(join(recorded, "links.json"), "utf8"),
					) as Record<string, string>;
					// git keeps no empty fd directory.
					for (const [at, target] of Object.entries(links)) {
						mkdirSync(dirname(join(proc, at)), { recursive: true });
						symlinkSync(target, join(proc, at));
					}
					// The recorder copies no boot id; the table only checks its form.
					mkdirSync(join(proc, "sys/kernel/random"), { recursive: true });
					writeFileSync(
						join(proc, "sys/kernel/random/boot_id"),
						"12345678-1234-1234-1234-123456789abc\n",
					);
					// The socket owner becomes this user (the recording ran as meta.uid).
					for (const table of ["tcp", "tcp6"]) {
						const file = join(proc, "net", table);
						writeFileSync(
							file,
							readFileSync(file, "utf8").replace(
								/^(\s*\d+:\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+)(\d+)/gm,
								(row, head: string, uid: string) =>
									Number(uid) === meta.uid
										? `${head}${process.getuid?.() ?? 0}`
										: row,
							),
						);
					}
					const { events, servers } = yield* open(
						join(dir, "events.db"),
						makeProcessTable(makeLinuxProcessAdapter(proc)),
						(commit) =>
							Effect.gen(function* () {
								yield* sessions(commit);
								yield* claudeRuns(commit, [
									{ taskId: "brec1", runId: "toolu_1" },
								]);
								yield* eventsUntil(1);
								yield* Effect.sleep(HOLD_MS * 3);
								return {
									events: yield* serverEvents,
									servers: yield* serversOf("s1"),
								};
							}),
					);
					return { meta, events, servers };
				}),
			).pipe(
				Effect.tap(({ meta, events, servers }) =>
					Effect.sync(() => {
						const seen = {
							session: "s1",
							type: "server_seen",
							server: { pid: meta.pid, port: meta.port },
							command: "node server.cjs",
							cwd: "/tmp/work/app",
							source: "detected",
						};
						expect(events).toMatchObject([seen]);
						// Whole seconds from btime and the stat ticks, within a second of the server's own clock.
						const startedAt = (events[0]?.server as { startedAt: number })
							.startedAt;
						expect(startedAt % 1000).toBe(0);
						expect(Math.abs(startedAt - meta.startedMs)).toBeLessThan(2000);
						expect(
							servers.map(({ key, taskKey }) => [key.port, taskKey]),
						).toEqual([[meta.port, { taskId: "brec1", runId: "toolu_1" }]]);
						const results = join(import.meta.dirname, "../../../test-results");
						mkdirSync(results, { recursive: true });
						writeFileSync(
							join(results, "82tn-32-33-8-recorded-proc.json"),
							JSON.stringify({ meta, events, servers }, null, 2),
						);
					}),
				),
			),
	);
});

describe("PortWatcher over the host's own process table", () => {
	// Unique per run: the host table sees every marked server, including a concurrent run's.
	const real = `real-${process.pid}`;
	it.live(
		"a real node server marked with its session is seen after the hold and gone after it exits",
		() =>
			withDir((dir) =>
				open(
					join(dir, "events.db"),
					makeProductionProcessTable(),
					(commit) =>
						Effect.gen(function* () {
							yield* commit([
								makeSessionCreatedEvent(real, {
									provider: "claude",
									createdAt: 100,
								}),
							]);
							const child = spawn(
								process.execPath,
								[
									"-e",
									'const s=require("http").createServer().listen(0,"127.0.0.1",()=>console.log(s.address().port))',
								],
								{
									cwd: dir,
									env: { ...process.env, CONDUIT_SESSION_ID: real },
									stdio: ["ignore", "pipe", "inherit"],
								},
							);
							// A failed wait must not leave the server running.
							return yield* Effect.gen(function* () {
								const port = yield* Effect.callback<number>((resume) => {
									child.stdout.once("data", (chunk: Buffer) =>
										resume(Effect.succeed(Number(String(chunk).trim()))),
									);
								});
								const seen = yield* eventsUntil(1);
								const servers = yield* serversOf(real);
								child.kill("SIGTERM");
								const events = yield* eventsUntil(2);
								const artifacts = join(import.meta.dirname, "artifacts");
								mkdirSync(artifacts, { recursive: true });
								writeFileSync(
									join(artifacts, "port-watcher-real-server.json"),
									`${JSON.stringify(events, null, "\t")}\n`,
								);
								return {
									port,
									pid: child.pid,
									seen,
									servers,
									events,
									after: yield* serversOf(real),
								};
							}).pipe(
								Effect.ensuring(Effect.sync(() => child.kill("SIGKILL"))),
							);
						}),
					[100, 300],
				),
			).pipe(
				Effect.tap(({ port, pid, seen, servers, events, after }) =>
					Effect.sync(() => {
						expect(seen).toEqual([
							{
								session: real,
								type: "server_seen",
								server: { pid, startedAt: expect.any(Number), port },
								command: expect.stringContaining("http"),
								cwd: expect.stringContaining("port-watcher-"),
								source: "detected",
							},
						]);
						expect(servers.map((server) => server.key.port)).toEqual([port]);
						expect(events[1]).toEqual({
							session: real,
							type: "server_gone",
							server: seen[0]?.server,
						});
						expect(after).toEqual([]);
					}),
				),
			),
		15_000,
	);
});
